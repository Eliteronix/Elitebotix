// Daily digest of the Elitebotix logs, posted into a Discord channel through a webhook.
//
// It runs on its own (Windows Task Scheduler, see the end of this comment), not inside the bot, so it
// still reports when a shard or the whole bot is hung.
//
// What it reports for the last 24 hours:
//  - pm2 status, restarts and uptime of the apps
//  - whether the shards are currently reporting to the manager (http://localhost:8080/metrics)
//  - stalls found by the shard watchdogs (heapSnapshots/shard-N-stalls.log) and where they happened
//  - the most frequent errors in the pm2 logs, gateway reconnects and osu! API pauses
// The full grouped details are attached as digest-details.txt.
//
// Configuration (environment variables or the .env file next to this script):
//   DIGEST_WEBHOOK_URL   Discord webhook URL of the channel (required unless --dry is used). Keep it secret.
//   DIGEST_HOURS         time window in hours, default 24
//   DIGEST_PM2_APPS      comma separated pm2 app names, default: Elitebotix,Elitebotix Archiver,Elitebotix Bancho,ElitebotixHelper,Gamify,Server
//   PM2_LOG_DIR          default: <home>/.pm2/logs
//   SHARD_DIAG_DIR       folder of the stall logs, default: ./heapSnapshots (same variable as the shards use)
//   DIGEST_METRICS_URL   default: http://localhost:8080/metrics
//
// Test without posting:   node dailyDigest.js --dry
// Run it every day at 07:00 server time:
//   schtasks /Create /SC DAILY /ST 07:00 /TN "Elitebotix Daily Digest" /RU Administrator /RP * /TR "\"C:\Program Files\nodejs\node.exe\" C:\Users\Administrator\Documents\GitHub\Elitebotix\dailyDigest.js"
// (It has to run as the user that owns the pm2 processes, otherwise 'pm2 jlist' sees no apps.)
//
// Notes: timestamps in the logs are treated as UTC (the server clock is UTC). Lines without a timestamp
// (for example in the Archiver error log) get the timestamp of the previous line, or of the file if they come first.

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { execFile } = require('child_process');

try {
	require('dotenv').config({ path: path.join(__dirname, '.env') });
} catch (e) {
	// dotenv not installed - the variables have to be set in the environment
}

const DRY = process.argv.includes('--dry');
const HOURS = Number(process.env.DIGEST_HOURS) || 24;
const WEBHOOK_URL = process.env.DIGEST_WEBHOOK_URL;
const PM2_LOG_DIR = process.env.PM2_LOG_DIR || path.join(os.homedir(), '.pm2', 'logs');
const DIAG_DIR = process.env.SHARD_DIAG_DIR || path.join(__dirname, 'heapSnapshots');
const METRICS_URL = process.env.DIGEST_METRICS_URL || 'http://localhost:8080/metrics';
const APPS = (process.env.DIGEST_PM2_APPS || 'Elitebotix,Elitebotix Archiver,Elitebotix Bancho,ElitebotixHelper,Gamify,Server')
	.split(',').map(name => name.trim()).filter(Boolean);
const STATE_FILE = path.join(DIAG_DIR, 'digest-state.json');

const SINCE = Date.now() - HOURS * 3600 * 1000;
const REPORT_STALE_SECONDS = 120;
const TOP_ERRORS_IN_EMBED = 5;
const TOP_ERRORS_IN_DETAILS = 40;

// Lines of the normal output log that count as problems (the error log counts completely)
const PROBLEM_REGEX = /error|exception|unhandled|rejection|failed|timeout|timed out|slow .* GC|heartbeat problem|still pending after|could not/i;
const GATEWAY_EVENT_REGEX = /\[(\d+)\] gateway event (\w+)/;
const SHARD_START_REGEX = /Shard (\d+) is ready with PID/;
// Messages that are no problems by themselves (node prints the first one when a process with an attached inspector exits)
const IGNORED_REGEX = /Waiting for the debugger to disconnect|broadcastEval aborted \(shard \d+ exited\)|aborted after \d+s: shard \d+ exited|Match \d+ unverified/;
const OSU_PAUSE_REGEX = /locally paused after rate limit|rate limited \(429\), pausing/i;

// The Bancho log writes 'YYYY-MM-DD HH:MM:SS' (with a space), the others 'YYYY-MM-DDTHH:MM:SS'. Without a parsed timestamp a line gets
// the time of the file and old lines are reported again every day.
function parseTimestamp(line) {
	const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/.exec(line);
	return match ? Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5], +match[6]) : null;
}

function signature(line) {
	return line
		.replace(/^\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?:?\s*/, '')
		.replace(/\[\d+\]/g, '[#]')
		.replace(/0x[0-9a-f]+/gi, '0x#')
		.replace(/\d+/g, '#')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 150);
}

function shorten(text, max) {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function formatDuration(ms) {
	const minutes = Math.floor(ms / 60000);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours}h`;
	return `${Math.floor(hours / 24)}d`;
}

function formatTime(ms) {
	return new Date(ms).toISOString().slice(5, 16).replace('T', ' ');
}

// Reads a log file entry by entry: a line with a timestamp or an unindented line starts a new entry,
// indented lines (stack traces) and lines starting with "}" belong to the entry before
async function* readEntries(file, mtimeMs) {
	const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
	let current = null;
	let lastTimestamp = mtimeMs;

	for await (const rawLine of rl) {
		const line = rawLine.replace(/\u001b\[[0-9;]*m/g, '');

		if (!line.trim()) {
			continue;
		}

		const timestamp = parseTimestamp(line);

		// The bot writes a timestamp in front of every line, also in front of stack trace lines. Those belong to the
		// entry before, which can be seen on what follows the timestamp: indentation or a closing bracket.
		const rest = line.replace(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?:?/, '');
		const isContinuation = timestamp === null
			? /^\s/.test(line) || line.startsWith('}')
			: /^ {2,}|^\t|^ ?[}\])]/.test(rest);

		if (isContinuation && current) {
			if (current.lines.length < 12) {
				current.lines.push(line);
			}

			continue;
		}

		if (current) {
			yield current;
		}

		if (timestamp !== null) {
			lastTimestamp = timestamp;
		}

		current = { timestamp: lastTimestamp, lines: [line] };
	}

	if (current) {
		yield current;
	}
}

function addGroup(groups, entry) {
	const key = signature(entry.lines[0]);
	const group = groups.get(key) || { count: 0, first: entry.timestamp, last: entry.timestamp, sample: entry.lines.slice(0, 4) };
	group.count++;
	group.first = Math.min(group.first, entry.timestamp);
	group.last = Math.max(group.last, entry.timestamp);
	groups.set(key, group);
}

function escapeRegex(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// pm2 names the log files <app name with dashes>-out.log / -error.log, the rotated ones get _<date> appended
function findLogFiles(appName) {
	const slug = appName.replace(/\s+/g, '-');
	const regex = new RegExp(`^${escapeRegex(slug)}-(out|error)(?:_+\\d{4}-\\d{2}-\\d{2}.*)?\\.log$`);
	const files = [];

	let names = [];
	try {
		names = fs.readdirSync(PM2_LOG_DIR);
	} catch (e) {
		return files;
	}

	for (const name of names) {
		const match = regex.exec(name);

		if (!match) {
			continue;
		}

		const file = path.join(PM2_LOG_DIR, name);
		const stat = fs.statSync(file);

		if (stat.mtimeMs >= SINCE) {
			files.push({ file, kind: match[1], mtimeMs: stat.mtimeMs });
		}
	}

	return files;
}

async function analyzePm2Logs() {
	const result = { apps: new Map(), gatewayEvents: new Map(), shardStarts: new Map(), osuPauses: 0, missingDir: !fs.existsSync(PM2_LOG_DIR) };

	for (const appName of APPS) {
		const groups = new Map();
		let total = 0;

		for (const { file, kind, mtimeMs } of findLogFiles(appName)) {
			try {
				for await (const entry of readEntries(file, mtimeMs)) {
					if (entry.timestamp < SINCE) {
						continue;
					}

					const text = entry.lines[0];

					const gateway = GATEWAY_EVENT_REGEX.exec(text);

					if (gateway) {
						const perShard = result.gatewayEvents.get(gateway[1]) || {};
						perShard[gateway[2]] = (perShard[gateway[2]] || 0) + 1;
						result.gatewayEvents.set(gateway[1], perShard);
						continue;
					}

					if (OSU_PAUSE_REGEX.test(text)) {
						result.osuPauses++;
						continue;
					}

					const started = SHARD_START_REGEX.exec(text);

					if (started) {
						result.shardStarts.set(started[1], (result.shardStarts.get(started[1]) || 0) + 1);
						continue;
					}

					if (IGNORED_REGEX.test(text)) {
						continue;
					}

					if (kind === 'out' && !PROBLEM_REGEX.test(text)) {
						continue;
					}

					total++;
					addGroup(groups, entry);
				}
			} catch (e) {
				addGroup(groups, { timestamp: Date.now(), lines: [`digest: could not read ${path.basename(file)}: ${e.message}`] });
			}
		}

		result.apps.set(appName, { total, groups });
	}

	return result;
}

function frameLocation(frameLine) {
	return frameLine.trim()
		.replace(/^at\s+/, '')
		.replace(/file:\/\/\/[A-Za-z]:\/Users\/[^/]+\/Documents\/GitHub\/Elitebotix\//g, '')
		.replace(/C:\\Users\\[^\\]+\\Documents\\GitHub\\Elitebotix\\/g, '');
}

// Picks the most telling frame of a stack sample: the first one in project code, else the first one
function pickFrame(frames) {
	const project = frames.find(frame => !/node:|node_modules/.test(frame));
	return frameLocation(project || frames[0] || 'unknown');
}

function analyzeStallLogs() {
	const result = { stalls: [], heapProfiles: 0, missing: false };

	let names = [];
	try {
		names = fs.readdirSync(DIAG_DIR);
	} catch (e) {
		result.missing = true;
		return result;
	}

	for (const name of names) {
		const match = /^shard-(\d+)-stalls\.log$/.exec(name);

		if (!match) {
			continue;
		}

		const shard = match[1];
		const lines = fs.readFileSync(path.join(DIAG_DIR, name), 'utf8').split(/\r?\n/);
		let stall = null;
		let sampleFrames = null;
		let sampleSnippet = null;

		const finishSample = () => {
			if (stall && sampleFrames && sampleFrames.length) {
				let location = pickFrame(sampleFrames);

				// code without a file (eval / broadcastEval): the watchdog logged the text around the stalled position
				if (location.includes('(?:') && sampleSnippet) {
					location = `${location} ${sampleSnippet}`;
				}

				stall.locations.add(location);
			}

			sampleFrames = null;
			sampleSnippet = null;
		};

		for (const line of lines) {
			const timestamp = parseTimestamp(line);

			if (timestamp !== null) {
				finishSample();

				if (line.includes('STALL STARTED')) {
					stall = timestamp >= SINCE ? { shard, start: timestamp, seconds: null, locations: new Set() } : null;

					if (stall) {
						result.stalls.push(stall);
					}
				} else if (line.includes('STALL SAMPLE')) {
					sampleFrames = [];
				} else if (line.includes('STALL ENDED')) {
					const ended = /after (\d+)s/.exec(line);

					if (stall && ended) {
						stall.seconds = Number(ended[1]);
					}

					stall = null;
				} else if (/RSS \d+ MiB >=/.test(line) && timestamp >= SINCE) {
					result.heapProfiles++;
				}

				continue;
			}

			if (sampleFrames && /^\s+at /.test(line)) {
				sampleFrames.push(line);
			}

			const around = sampleFrames && /^\s+line \d+, around column (\d+): (.*)$/.exec(line);

			if (around) {
				const position = Math.min(Number(around[1]) - 1, 100);
				sampleSnippet = `\`${around[2].slice(Math.max(0, position - 30), position + 70)}\``;
			}
		}

		finishSample();
	}

	return result;
}

async function readMetrics() {
	try {
		const response = await fetch(METRICS_URL, { signal: AbortSignal.timeout(5000) });
		const text = await response.text();
		const shards = new Map();

		for (const line of text.split('\n')) {
			const match = /^(shard_last_report_age_seconds|shard_ws_status)\{[^}]*shard="(\d+)"[^}]*\}\s+(\S+)/.exec(line);

			if (match) {
				const shard = shards.get(match[2]) || {};
				shard[match[1] === 'shard_ws_status' ? 'status' : 'reportAge'] = Number(match[3]);
				shards.set(match[2], shard);
			}
		}

		return { reachable: true, shards };
	} catch (e) {
		return { reachable: false, error: e.message, shards: new Map() };
	}
}

function readPm2() {
	return new Promise(resolve => {
		const windows = process.platform === 'win32';

		execFile(windows ? 'pm2.cmd' : 'pm2', ['jlist'], { shell: windows, maxBuffer: 50 * 1024 * 1024, timeout: 30000 }, (error, stdout) => {
			try {
				// pm2 may print other text before the json
				resolve({ apps: JSON.parse(stdout.slice(stdout.indexOf('['))) });
			} catch (e) {
				resolve({ apps: [], error: error ? error.message : 'could not parse the output of pm2 jlist' });
			}
		});
	});
}

function loadState() {
	try {
		return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
	} catch (e) {
		return {};
	}
}

function saveState(state) {
	try {
		fs.mkdirSync(DIAG_DIR, { recursive: true });
		fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
	} catch (e) {
		// the restart difference is just a convenience
	}
}

function buildDigest({ pm2, metrics, stalls, logs }) {
	const fields = [];
	const details = [];
	let severity = 0; // 0 = fine, 1 = something to look at, 2 = problem now

	const addField = (name, lines) => {
		const value = shorten(lines.join('\n') || '-', 1000);
		fields.push({ name: shorten(name, 250), value, inline: false });
	};

	// pm2
	const previous = loadState().restarts || {};
	const restarts = {};
	const pm2Lines = [];

	if (pm2.error && !pm2.apps.length) {
		severity = 2;
		pm2Lines.push(`⚠️ could not read pm2: ${shorten(pm2.error, 200)}`);
	}

	for (const appName of APPS) {
		const app = pm2.apps.find(entry => entry.name === appName);

		if (!app) {
			if (!pm2.error) {
				pm2Lines.push(`❓ ${appName} - not found in pm2`);
				severity = Math.max(severity, 1);
			}

			continue;
		}

		const online = app.pm2_env.status === 'online';
		const restartCount = app.pm2_env.restart_time || 0;
		const delta = previous[appName] === undefined ? null : restartCount - previous[appName];
		restarts[appName] = restartCount;

		if (!online) {
			severity = 2;
		} else if (delta > 0) {
			severity = Math.max(severity, 1);
		}

		const memory = app.monit && app.monit.memory ? `${Math.round(app.monit.memory / 1048576)} MiB` : '-';
		pm2Lines.push(`${online ? '✅' : '🔴'} **${appName}** ${app.pm2_env.status}${online ? ` · up ${formatDuration(Date.now() - app.pm2_env.pm_uptime)}` : ''} · ${restartCount} restarts${delta === null ? '' : ` (${delta >= 0 ? '+' : ''}${delta} since last digest)`} · ${memory}`);
	}

	saveState({ restarts, at: new Date().toISOString() });
	addField('pm2', pm2Lines);

	// Shards right now
	const shardLines = [];

	if (!metrics.reachable) {
		severity = 2;
		shardLines.push(`🔴 metrics endpoint not reachable (${shorten(metrics.error, 120)}) - the manager may be down`);
	} else {
		const stale = [];
		const notReady = [];
		let maxAge = 0;

		for (const [shard, values] of [...metrics.shards].sort((a, b) => Number(a[0]) - Number(b[0]))) {
			maxAge = Math.max(maxAge, values.reportAge || 0);

			if ((values.reportAge || 0) > REPORT_STALE_SECONDS) stale.push(`${shard} (${Math.round(values.reportAge)}s)`);
			if (values.status !== undefined && values.status !== 0) notReady.push(`${shard} (status ${values.status})`);
		}

		shardLines.push(`${metrics.shards.size} shards reporting, oldest report ${Math.round(maxAge)}s ago`);

		if (stale.length) {
			severity = 2;
			shardLines.push(`🔴 not reporting: ${stale.join(', ')}`);
		}

		if (notReady.length) {
			severity = Math.max(severity, 1);
			shardLines.push(`⚠️ gateway not ready: ${notReady.join(', ')}`);
		}
	}

	addField('Shards right now', shardLines);

	// Stalls
	const stallLines = [];

	if (stalls.missing) {
		stallLines.push(`no stall log folder (${DIAG_DIR})`);
	} else if (!stalls.stalls.length) {
		stallLines.push(`✅ none in the last ${HOURS}h`);
	} else {
		const perShard = new Map();
		const locations = new Map();
		let longest = null;

		for (const stall of stalls.stalls) {
			const entry = perShard.get(stall.shard) || { count: 0, max: 0 };
			entry.count++;
			entry.max = Math.max(entry.max, stall.seconds || 0);
			perShard.set(stall.shard, entry);

			if (!longest || (stall.seconds || 0) > (longest.seconds || 0)) {
				longest = stall;
			}

			for (const location of stall.locations) {
				locations.set(location, (locations.get(location) || 0) + 1);
			}
		}

		const ongoing = stalls.stalls.filter(stall => stall.seconds === null);
		const long = stalls.stalls.filter(stall => (stall.seconds || 0) >= 10).length;
		severity = Math.max(severity, long || ongoing.length ? 1 : 0);

		stallLines.push(`${stalls.stalls.length} stalls, ${long} of them 10s or longer, longest ${longest.seconds === null ? 'still running' : `${longest.seconds}s`} (shard ${longest.shard}, ${formatTime(longest.start)} UTC)`);
		stallLines.push([...perShard].sort((a, b) => Number(a[0]) - Number(b[0])).map(([shard, entry]) => `s${shard} ×${entry.count} (max ${entry.max}s)`).join(' · '));

		const top = [...locations].sort((a, b) => b[1] - a[1]).slice(0, 5);

		if (top.length) {
			stallLines.push('Where:');
			top.forEach(([location, count]) => stallLines.push(`×${count} ${shorten(location, 100)}`));
		}

		if (ongoing.length) {
			stallLines.push(`🔴 not finished: ${ongoing.map(stall => `shard ${stall.shard} since ${formatTime(stall.start)}`).join(', ')}`);
			severity = 2;
		}

		if (stalls.heapProfiles) {
			stallLines.push(`${stalls.heapProfiles} heap profile dump(s) written (high memory)`);
		}
	}

	addField(`Stalls (last ${HOURS}h)`, stallLines);

	// Gateway events and osu! API
	const gatewayLines = [];

	for (const [shard, events] of [...logs.gatewayEvents].sort((a, b) => Number(a[0]) - Number(b[0]))) {
		gatewayLines.push(`s${shard}: ${Object.entries(events).map(([event, count]) => `${event.replace(/^shard/, '')} ×${count}`).join(', ')}`);
	}

	addField('Gateway events', gatewayLines.length ? [gatewayLines.join(' · ')] : ['✅ none']);

	if (logs.shardStarts.size) {
		const starts = [...logs.shardStarts].sort((a, b) => Number(a[0]) - Number(b[0]));
		const restarted = starts.filter(([, count]) => count > 1);

		severity = Math.max(severity, restarted.length ? 1 : 0);
		addField('Shard process starts', [starts.map(([shard, count]) => `s${shard} ×${count}`).join(' · '), restarted.length ? `⚠️ restarted more than once: ${restarted.map(([shard]) => shard).join(', ')}` : '(one start each = no shard restarts)']);
	}
	addField('osu! API', [`${logs.osuPauses} local pause(s) after a 429 in the log`]);

	// Errors per app
	for (const [appName, { total, groups }] of logs.apps) {
		const sorted = [...groups].sort((a, b) => b[1].count - a[1].count);

		details.push(`===== ${appName}: ${total} problem entries, ${sorted.length} distinct =====`);

		for (const [key, group] of sorted.slice(0, TOP_ERRORS_IN_DETAILS)) {
			details.push(`\n×${group.count}  ${formatTime(group.first)} - ${formatTime(group.last)} UTC\n${group.sample.join('\n')}`);
		}

		details.push('');

		if (!total) {
			continue;
		}

		severity = Math.max(severity, 1);
		addField(`Errors - ${appName} (${total})`, sorted.slice(0, TOP_ERRORS_IN_EMBED).map(([key, group]) => `×${group.count} ${shorten(key, 140)}`));
	}

	if (logs.missingDir) {
		severity = Math.max(severity, 1);
		addField('pm2 logs', [`log folder not found: ${PM2_LOG_DIR}`]);
	}

	if (stalls.stalls.length) {
		details.push('===== Stalls =====');

		for (const stall of stalls.stalls.sort((a, b) => a.start - b.start)) {
			details.push(`${new Date(stall.start).toISOString()} shard ${stall.shard} ${stall.seconds === null ? 'not finished' : `${stall.seconds}s`}: ${[...stall.locations].join(' | ') || 'no sample'}`);
		}
	}

	return { severity, fields, details: details.join('\n') };
}

// Discord limits an embed to 25 fields and 6000 characters in total
function limitEmbed(fields) {
	const kept = [];
	let size = 0;

	for (const field of fields.slice(0, 25)) {
		const fieldSize = field.name.length + field.value.length;

		if (size + fieldSize > 5500) {
			break;
		}

		kept.push(field);
		size += fieldSize;
	}

	return kept;
}

async function postToDiscord(embed, details) {
	const form = new FormData();
	form.append('payload_json', JSON.stringify({ embeds: [embed], attachments: [{ id: 0, filename: 'digest-details.txt' }] }));
	form.append('files[0]', new Blob([details || 'nothing to report'], { type: 'text/plain' }), 'digest-details.txt');

	const response = await fetch(WEBHOOK_URL, { method: 'POST', body: form, signal: AbortSignal.timeout(30000) });

	if (!response.ok) {
		throw new Error(`Discord answered ${response.status}: ${shorten(await response.text(), 300)}`);
	}
}

async function main() {
	const [pm2, metrics, logs] = await Promise.all([readPm2(), readMetrics(), analyzePm2Logs()]);
	const stalls = analyzeStallLogs();
	const { severity, fields, details } = buildDigest({ pm2, metrics, stalls, logs });

	const embed = {
		title: `Elitebotix daily digest (last ${HOURS}h)`,
		description: ['Everything looks fine.', 'Worth a look.', 'Needs attention now.'][severity],
		color: [0x2ecc71, 0xe67e22, 0xe74c3c][severity],
		fields: limitEmbed(fields),
		timestamp: new Date().toISOString(),
	};

	if (DRY) {
		console.log(`${embed.title} - ${embed.description}`);
		embed.fields.forEach(field => console.log(`\n## ${field.name}\n${field.value}`));
		console.log(`\n----- digest-details.txt (${details.length} chars) -----\n${details.slice(0, 3000)}`);
		return;
	}

	if (!WEBHOOK_URL) {
		throw new Error('DIGEST_WEBHOOK_URL is not set');
	}

	await postToDiscord(embed, details);
}

main().catch(error => {
	console.error('dailyDigest.js |', error.message);
	process.exit(1);
});
