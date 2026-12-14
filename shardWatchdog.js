// Watchdog thread of a shard (started from shardMetrics.js).
//
// The main thread cannot diagnose itself while it is blocked, so this worker thread does it:
//  - The main thread writes a heartbeat timestamp into shared memory every ~100ms.
//  - If the heartbeat is older than STALL_MS the worker attaches to the main thread through the
//    inspector, pauses it, writes the current JS stack to a log file and resumes it again.
//    It repeats this every SAMPLE_INTERVAL_MS while the stall lasts, so a long stall gives a few
//    stacks that show what the shard was busy with.
//  - A sampling heap profiler runs on the main thread (cheap). If the process RSS grows above
//    HEAP_PROFILE_RSS_MB the live allocations are written to the log grouped by the code that allocated them.
//  - Optional and off by default: above HEAP_SNAPSHOT_RSS_MB a full heap snapshot is written. Careful: writing a
//    snapshot needs several times the heap size in additional memory and blocks the shard while doing so.
//
// Everything is written with synchronous fs calls directly from this thread, because console output of
// a worker is relayed through the (blocked) main thread.

const { workerData, parentPort } = require('worker_threads');
const inspector = require('inspector');
const fs = require('fs');
const path = require('path');

const { sharedBuffer, shardId, stallMs, sampleIntervalMs, maxSamplesPerStall, heapProfileRssMb, heapSnapshotRssMb, outDir } = workerData;
const heartbeat = new BigInt64Array(sharedBuffer);

const CHECK_INTERVAL_MS = 1000;
const HEAP_SNAPSHOT_COOLDOWN_MS = 30 * 60 * 1000;
const MAX_HEAP_SNAPSHOTS = 1;
const HEAP_PROFILE_COOLDOWN_MS = 2 * 60 * 1000;
const MAX_HEAP_PROFILES = 3;
const HEAP_PROFILE_TOP_SITES = 25;

fs.mkdirSync(outDir, { recursive: true });

const logFile = path.join(outDir, `shard-${shardId}-stalls.log`);

function log(line) {
	try {
		fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
	} catch (e) {
		// nothing sensible to do if the log cannot be written
	}
}

let session = null;

function getSession() {
	if (!session) {
		session = new inspector.Session();
		session.connectToMainThread();
	}

	return session;
}

function post(method, params) {
	return new Promise((resolve, reject) => {
		getSession().post(method, params, (err, result) => err ? reject(err) : resolve(result));
	});
}

// Pauses the main thread, returns its current stack and resumes it
async function sampleMainThreadStack() {
	const activeSession = getSession();

	const paused = new Promise(resolve => activeSession.once('Debugger.paused', message => resolve(message.params)));

	// Frames of CommonJS modules do not always carry their url, so remember the url of every script
	const scriptUrls = new Map();
	const onScriptParsed = message => scriptUrls.set(message.params.scriptId, message.params.url);
	activeSession.on('Debugger.scriptParsed', onScriptParsed);

	await post('Debugger.enable');
	// Debugger.pause only completes once the main thread executes JS again, so it is not awaited here
	activeSession.post('Debugger.pause', () => { });

	const params = await paused;

	// Whatever happens from here on, the main thread must be resumed again
	try {
		const lines = [];
		const unnamedScripts = new Map(); // scriptId -> first line seen in it

		// The first 20 frames are logged. If they are all library code (e.g. sequelize internals), also log the first
		// frame of the bot's own code deeper in the stack, because that is what tells where the work was started.
		let loggedOwnCode = false;
		let skippedFrames = 0;
		for (const frame of params.callFrames) {
			const name = frame.functionName || '(anonymous)';
			const url = frame.url || scriptUrls.get(frame.location.scriptId) || '?';
			const isOwnCode = !/^node:|node_modules/.test(url) && url !== '?';

			if (lines.length >= 20) {
				if (loggedOwnCode || !isOwnCode) {
					skippedFrames++;
					continue;
				}
				lines.push(`    ... ${skippedFrames} more frames, first frame of project code:`);
			}

			if (isOwnCode) {
				loggedOwnCode = true;
			}

			lines.push(`    at ${name} (${url}:${frame.location.lineNumber + 1}:${frame.location.columnNumber + 1})`);

			if (url === '?' && !unnamedScripts.has(frame.location.scriptId) && unnamedScripts.size < 2) {
				unnamedScripts.set(frame.location.scriptId, frame.location);
			}
		}

		// Scripts without a file (eval, broadcastEval, new Function) cannot be found from the url, so log what the code looks like
		for (const [scriptId, location] of unnamedScripts) {
			try {
				const { scriptSource } = await post('Debugger.getScriptSource', { scriptId });
				const sourceLines = scriptSource.split('\n');
				const flat = text => text.replace(/\s+/g, ' ').trim();
				const atLine = sourceLines[location.lineNumber] || '';
				const from = Math.max(0, location.columnNumber - 100);

				lines.push(`    source of script without file (id ${scriptId}, ${sourceLines.length} lines, ${scriptSource.length} chars):`);
				lines.push(`      starts with: ${flat(scriptSource.slice(0, 300))}`);
				lines.push(`      line ${location.lineNumber + 1}, around column ${location.columnNumber + 1}: ${flat(atLine.slice(from, location.columnNumber + 150))}`);
			} catch (e) {
				lines.push(`    could not read the source of script ${scriptId}: ${e && e.message}`);
			}
		}

		return lines.join('\n');
	} finally {
		try {
			await post('Debugger.resume');
		} catch (e) {
			log(`could not resume the main thread: ${e && e.message}`);
		}

		try {
			await post('Debugger.disable');
		} catch (e) {
			// ignore, resuming is what matters
		}

		activeSession.removeListener('Debugger.scriptParsed', onScriptParsed);
	}
}

// Live allocations (sampled) grouped by the function that allocated them, biggest first
async function sampleLiveAllocations() {
	const { profile } = await post('HeapProfiler.getSamplingProfile');
	const sites = new Map();
	const stack = [profile.head];
	let total = 0;

	while (stack.length) {
		const node = stack.pop();

		if (node.selfSize > 0) {
			const frame = node.callFrame;
			const key = `${frame.functionName || '(anonymous)'} (${frame.url || '?'}:${frame.lineNumber + 1}:${frame.columnNumber + 1})`;
			sites.set(key, (sites.get(key) || 0) + node.selfSize);
			total += node.selfSize;
		}

		for (const child of node.children) {
			stack.push(child);
		}
	}

	const top = [...sites.entries()].sort((a, b) => b[1] - a[1]).slice(0, HEAP_PROFILE_TOP_SITES);

	return `sampled live heap allocations: ${Math.round(total / 1048576)} MiB in total, top ${top.length} allocation sites:\n` +
		top.map(([key, size]) => `    ${(size / 1048576).toFixed(1)} MiB  ${key}`).join('\n');
}

async function writeHeapSnapshot() {
	const file = path.join(outDir, `shard-${shardId}-${new Date().toISOString().replace(/[:.]/g, '-')}.heapsnapshot`);
	const fd = fs.openSync(file, 'w');
	const activeSession = getSession();

	const onChunk = message => fs.writeSync(fd, message.params.chunk);
	activeSession.on('HeapProfiler.addHeapSnapshotChunk', onChunk);

	try {
		await post('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
	} finally {
		activeSession.removeListener('HeapProfiler.addHeapSnapshotChunk', onChunk);
		fs.closeSync(fd);
	}

	return file;
}

let stallStartedAt = null;
let samplesThisStall = 0;
let lastSampleAt = 0;
let sampling = false;

let profilesTaken = 0;
let lastProfileAt = 0;
let profiling = false;

let snapshotsTaken = 0;
let lastSnapshotAt = 0;
let snapshotting = false;

async function check() {
	const now = Date.now();
	const ageMs = now - Number(Atomics.load(heartbeat, 0));

	// A heartbeat of 0 means the main thread did not start yet
	if (Atomics.load(heartbeat, 0) === 0n) {
		return;
	}

	if (ageMs >= stallMs) {
		if (stallStartedAt === null) {
			stallStartedAt = now - ageMs;
			samplesThisStall = 0;
			lastSampleAt = 0;
			log(`STALL STARTED: main thread silent for ${Math.round(ageMs / 1000)}s | rss ${Math.round(process.memoryUsage.rss() / 1048576)} MiB`);
		}

		if (!sampling && !snapshotting && samplesThisStall < maxSamplesPerStall && now - lastSampleAt >= sampleIntervalMs) {
			sampling = true;
			samplesThisStall++;
			lastSampleAt = now;

			try {
				const stack = await sampleMainThreadStack();
				log(`STALL SAMPLE ${samplesThisStall} (stalled ${Math.round((Date.now() - stallStartedAt) / 1000)}s | rss ${Math.round(process.memoryUsage.rss() / 1048576)} MiB):\n${stack}`);
			} catch (e) {
				log(`STALL SAMPLE ${samplesThisStall} failed: ${e && e.message}`);
			} finally {
				sampling = false;
			}
		}
	} else if (stallStartedAt !== null && ageMs < stallMs / 2) {
		log(`STALL ENDED after ${Math.round((now - stallStartedAt) / 1000)}s | rss ${Math.round(process.memoryUsage.rss() / 1048576)} MiB`);
		stallStartedAt = null;
	}

	if (heapProfileRssMb > 0 && !profiling && !snapshotting && profilesTaken < MAX_HEAP_PROFILES && now - lastProfileAt > HEAP_PROFILE_COOLDOWN_MS) {
		const rssMb = process.memoryUsage.rss() / 1048576;

		if (rssMb >= heapProfileRssMb) {
			profiling = true;
			profilesTaken++;
			lastProfileAt = now;

			try {
				log(`RSS ${Math.round(rssMb)} MiB >= ${heapProfileRssMb} MiB | ${await sampleLiveAllocations()}`);
			} catch (e) {
				log(`heap profile failed: ${e && e.message}`);
			} finally {
				profiling = false;
			}
		}
	}

	if (heapSnapshotRssMb > 0 && !snapshotting && snapshotsTaken < MAX_HEAP_SNAPSHOTS && now - lastSnapshotAt > HEAP_SNAPSHOT_COOLDOWN_MS) {
		const rssMb = process.memoryUsage.rss() / 1048576;

		if (rssMb >= heapSnapshotRssMb) {
			snapshotting = true;
			snapshotsTaken++;
			lastSnapshotAt = now;

			log(`RSS ${Math.round(rssMb)} MiB >= ${heapSnapshotRssMb} MiB, writing heap snapshot`);

			try {
				const file = await writeHeapSnapshot();
				log(`heap snapshot written: ${file}`);
			} catch (e) {
				log(`heap snapshot failed: ${e && e.message}`);
			} finally {
				snapshotting = false;
			}
		}
	}
}

if (heapProfileRssMb > 0) {
	post('HeapProfiler.enable')
		.then(() => post('HeapProfiler.startSampling', { samplingInterval: 262144 }))
		.catch(e => log(`could not start the sampling heap profiler: ${e && e.message}`));
}

setInterval(() => {
	check().catch(e => log(`watchdog check failed: ${e && e.message}`));
}, CHECK_INTERVAL_MS);

parentPort.postMessage('watchdog-started');
