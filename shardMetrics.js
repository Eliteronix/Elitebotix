// Shard health metrics.
//
// Shard side:   startShardReporter(client) is called once from bot.js. It measures event loop lag,
//               gateway state and in-flight broadcastEval calls and reports them to the manager
//               every REPORT_INTERVAL_MS via process.send().
// Manager side: registerManagerMetrics(...) is called once from index.js. It turns those reports
//               into Prometheus metrics (labelled per shard) and also exposes how long ago each shard
//               last reported. A shard whose event loop is blocked cannot report, so
//               shard_last_report_age_seconds growing is the clearest "this shard is hung" signal.

const { performance, PerformanceObserver, constants: perfConstants } = require('perf_hooks');
const { Worker } = require('worker_threads');
const path = require('path');

const REPORT_INTERVAL_MS = 15000;
const LAG_TICK_MS = 100;
const GC_SLOW_MS = 500;                      // log single garbage collection pauses at least this long
const BROADCAST_SLOW_MS = 5 * 60 * 1000;     // log broadcastEval calls pending longer than this
const BROADCAST_TIMEOUT_MS = 15 * 60 * 1000; // reject them after this, a call to an exited shard never settles

// Gateway related events of the discord.js Client that are counted per shard
const GATEWAY_EVENTS = ['shardDisconnect', 'shardReconnecting', 'shardResume', 'shardError', 'invalidated'];

// Debug messages that hint at a dead / zombie gateway connection
const HEARTBEAT_PROBLEM_REGEX = /not acknowledged|missed|zombie|failed to (send )?heartbeat|heartbeat.*(fail|timeout|timed out)/i;

function sendToManager(message) {
	try {
		process.send(message);
	} catch (e) {
		// IPC channel closed (e.g. the manager is shutting down) - nothing to do
	}
}


// Starts the watchdog thread (see shardWatchdog.js) and returns a function that has to be called regularly
// by the main thread to show that it is alive.
// Optional environment variables:
//   SHARD_STALL_MS                   stall detection threshold, default 5000
//   SHARD_HEAP_PROFILE_RSS_MB        RSS in MiB that logs the top allocation sites of the live heap, default 1000, 0 = off
//   SHARD_HEAP_SNAPSHOT_RSS_MB       RSS in MiB that writes a full heap snapshot, default 0 = off (needs lots of extra memory)
//   SHARD_DIAG_DIR                   output folder, default ./heapSnapshots (already gitignored)
function startStallWatchdog(shardId) {
	const sharedBuffer = new SharedArrayBuffer(8);
	const heartbeat = new BigInt64Array(sharedBuffer);
	const beat = () => Atomics.store(heartbeat, 0, BigInt(Date.now()));

	beat();

	// A debugger (breakpoint, 'debugger;') freezes the main thread on purpose. The watchdog would treat that as a stall,
	// pause the thread itself and resume it again, which silently continues the code after a few seconds.
	if (process.env.SHARD_STALL_MS === '0' || require('inspector').url() !== undefined) {
		return beat;
	}

	try {
		const worker = new Worker(path.join(__dirname, 'shardWatchdog.js'), {
			workerData: {
				sharedBuffer: sharedBuffer,
				shardId: shardId,
				stallMs: parseInt(process.env.SHARD_STALL_MS) || 5000,
				sampleIntervalMs: 5000,
				maxSamplesPerStall: 6,
				heapProfileRssMb: process.env.SHARD_HEAP_PROFILE_RSS_MB === undefined ? 1000 : parseInt(process.env.SHARD_HEAP_PROFILE_RSS_MB) || 0,
				heapSnapshotRssMb: parseInt(process.env.SHARD_HEAP_SNAPSHOT_RSS_MB) || 0,
				outDir: process.env.SHARD_DIAG_DIR || path.join(__dirname, 'heapSnapshots'),
			},
		});

		worker.on('error', (e) => {
			// eslint-disable-next-line no-console
			console.warn('shardMetrics.js | watchdog thread crashed', e.message);
		});

		// The watchdog must never keep the shard alive on its own
		worker.unref();
	} catch (e) {
		// eslint-disable-next-line no-console
		console.warn('shardMetrics.js | could not start watchdog thread', e.message);
	}

	return beat;
}

// The first few stack frames outside of this file, to tell which code started a broadcastEval
function getBroadcastCaller() {
	return (new Error().stack || '')
		.split('\n')
		.slice(1)
		.filter(line => !line.includes('shardMetrics.js'))
		.slice(0, 3)
		.map(line => line.trim().replace(/^at (async )?/, ''))
		.join(' <- ') || 'unknown';
}

function startShardReporterUnsafe(client) {
	const getShardId = () => {
		if (client.shard && Array.isArray(client.shard.ids) && client.shard.ids.length) {
			return client.shard.ids[0];
		}

		return client.shardId ?? 0;
	};

	// Event loop lag: a timer that should fire every LAG_TICK_MS reports how late it actually was
	let lastTick = performance.now();
	let maxLagMs = 0;

	const beat = startStallWatchdog(getShardId());

	setInterval(() => {
		const now = performance.now();
		maxLagMs = Math.max(maxLagMs, now - lastTick - LAG_TICK_MS);
		lastTick = now;
		beat();
	}, LAG_TICK_MS);

	// Track broadcastEval calls that have not settled yet
	const pendingBroadcasts = new Map();
	const abortBroadcast = new Map(); // id -> function(reason) that rejects the pending call
	let nextBroadcastId = 0;

	if (client.shard && typeof client.shard.broadcastEval === 'function') {
		const originalBroadcastEval = client.shard.broadcastEval.bind(client.shard);

		client.shard.broadcastEval = (...args) => {
			const id = ++nextBroadcastId;
			const startedAt = Date.now();
			const caller = getBroadcastCaller();
			pendingBroadcasts.set(id, startedAt);

			let promise;
			try {
				promise = originalBroadcastEval(...args);
			} catch (e) {
				pendingBroadcasts.delete(id);
				throw e;
			}

			if (!promise || typeof promise.then !== 'function') {
				pendingBroadcasts.delete(id);
				return promise;
			}

			return watchBroadcast(promise, id, startedAt, caller);
		};
	}

	function watchBroadcast(promise, id, startedAt, caller) {
		const label = `[${getShardId()}] broadcastEval #${id} from ${caller}`;
		let wasSlow = false;

		const watched = new Promise((resolve, reject) => {
			const slowTimer = setTimeout(() => {
				wasSlow = true;
				// eslint-disable-next-line no-console
				console.warn(`${label} still pending after ${BROADCAST_SLOW_MS / 60000} minutes`);
			}, BROADCAST_SLOW_MS);

			const timeoutTimer = setTimeout(() => {
				pendingBroadcasts.delete(id);
				// eslint-disable-next-line no-console
				console.warn(`${label} timed out after ${BROADCAST_TIMEOUT_MS / 60000} minutes`);
				reject(new Error(`broadcastEval timed out (${caller})`));
			}, BROADCAST_TIMEOUT_MS);

			slowTimer.unref();
			timeoutTimer.unref();

			abortBroadcast.set(id, (reason) => {
				clearTimeout(slowTimer);
				clearTimeout(timeoutTimer);
				pendingBroadcasts.delete(id);
				abortBroadcast.delete(id);
				// eslint-disable-next-line no-console
				console.warn(`${label} aborted after ${Math.round((Date.now() - startedAt) / 1000)}s: ${reason}`);
				reject(new Error(`broadcastEval aborted (${reason})`));
			});

			const settle = () => {
				clearTimeout(slowTimer);
				clearTimeout(timeoutTimer);
				pendingBroadcasts.delete(id);
				abortBroadcast.delete(id);

				if (wasSlow) {
					// eslint-disable-next-line no-console
					console.warn(`${label} settled after ${Math.round((Date.now() - startedAt) / 1000)}s`);
				}
			};

			promise.then(result => {
				settle();
				resolve(result);
			}, error => {
				settle();
				reject(error);
			});
		});

		// Many callers fire a broadcastEval without waiting for it. A call that is aborted or times out because a
		// shard exited has already been logged, so it must not also end up as an unhandled rejection there.
		// Callers that await the call still get the rejection, other errors are passed on as before.
		watched.catch((error) => {
			if (!/^broadcastEval (aborted|timed out)/.test(error && error.message)) {
				throw error;
			}
		});

		return watched;
	}

	// A call to a shard that exits while the call is in flight never settles, so the manager tells
	// every shard when one dies and the calls started before that moment are rejected right away
	process.on('message', (message) => {
		if (!message || message.type !== 'shardDied') {
			return;
		}

		for (const [id, abort] of [...abortBroadcast.entries()]) {
			const startedAt = pendingBroadcasts.get(id);
			if (startedAt === undefined || startedAt <= message.at) {
				abort(`shard ${message.shardId} exited`);
			}
		}
	});

	// Gateway events
	for (const eventName of GATEWAY_EVENTS) {
		client.on(eventName, (...args) => {
			sendToManager({ type: 'shardEvent', shardId: getShardId(), event: eventName });

			// Routine reconnect/resume pairs only go to the metrics, they are logged only when something is off
			if (eventName === 'shardReconnecting' || eventName === 'shardResume') {
				return;
			}

			// console.warn on purpose: console.error is wrapped in bot.js and counted as an error
			// eslint-disable-next-line no-console
			console.warn(`[${getShardId()}] gateway event ${eventName}`, eventName === 'shardDisconnect' ? `code ${args[0]?.code}` : '');
		});
	}

	client.on('debug', (message) => {
		if (typeof message === 'string' && HEARTBEAT_PROBLEM_REGEX.test(message)) {
			sendToManager({ type: 'shardEvent', shardId: getShardId(), event: 'heartbeatProblem' });
			// eslint-disable-next-line no-console
			console.warn(`[${getShardId()}] heartbeat problem: ${message}`);
		}
	});

	// Garbage collection pauses (a long major GC blocks the event loop like any other synchronous code)
	let gcMaxPauseMs = 0;
	let gcPauseTotalMs = 0;

	try {
		const gcKinds = {
			[perfConstants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
			[perfConstants.NODE_PERFORMANCE_GC_MINOR]: 'minor',
			[perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental',
			[perfConstants.NODE_PERFORMANCE_GC_WEAKCB]: 'weakcb',
		};

		const gcObserver = new PerformanceObserver((list) => {
			for (const entry of list.getEntries()) {
				gcMaxPauseMs = Math.max(gcMaxPauseMs, entry.duration);
				gcPauseTotalMs += entry.duration;

				if (entry.duration >= GC_SLOW_MS) {
					const kind = gcKinds[entry.detail ? entry.detail.kind : entry.kind] || 'unknown';
					const memory = process.memoryUsage();
					// eslint-disable-next-line no-console
					console.warn(`[${getShardId()}] slow ${kind} GC: ${Math.round(entry.duration)}ms | heap ${Math.round(memory.heapUsed / 1048576)}/${Math.round(memory.heapTotal / 1048576)} MiB | rss ${Math.round(memory.rss / 1048576)} MiB`);
				}
			}
		});

		gcObserver.observe({ entryTypes: ['gc'] });
	} catch (e) {
		// eslint-disable-next-line no-console
		console.warn('shardMetrics.js | could not observe garbage collection', e.message);
	}

	// CPU time and event loop utilization since the previous report
	let lastCpuUsage = process.cpuUsage();
	let lastElu = performance.eventLoopUtilization();

	setInterval(() => {
		try {
			report();
		} catch (e) {
			// eslint-disable-next-line no-console
			console.warn('shardMetrics.js | report failed', e.message);
		}
	}, REPORT_INTERVAL_MS);

	function report() {
		let osuApiBlocked = 0;
		try {
			const osu = require('node-osu');
			osuApiBlocked = typeof osu.Api.isBlocked === 'function' && osu.Api.isBlocked() ? 1 : 0;
		} catch (e) {
			// node-osu not available / not patched
		}

		const now = Date.now();
		let oldestPendingBroadcastMs = 0;
		for (const startedAt of pendingBroadcasts.values()) {
			oldestPendingBroadcastMs = Math.max(oldestPendingBroadcastMs, now - startedAt);
		}

		// CPU seconds used by this process since the previous report, and how busy its event loop was
		const cpuUsage = process.cpuUsage(lastCpuUsage);
		const cpuSeconds = (cpuUsage.user + cpuUsage.system) / 1e6;
		lastCpuUsage = process.cpuUsage();

		const eluDiff = performance.eventLoopUtilization(lastElu);
		lastElu = performance.eventLoopUtilization();

		const memory = process.memoryUsage();
		const ping = client.ws && Number.isFinite(client.ws.ping) ? client.ws.ping : -1;

		sendToManager({
			type: 'shardMetrics',
			shardId: getShardId(),
			eventLoopLagMaxMs: Math.round(maxLagMs),
			wsStatus: client.ws ? client.ws.status : -1,
			wsPingMs: ping,
			rssBytes: memory.rss,
			heapUsedBytes: memory.heapUsed,
			pendingBroadcastEvals: pendingBroadcasts.size,
			oldestPendingBroadcastEvalSeconds: Math.round(oldestPendingBroadcastMs / 1000),
			osuApiBlocked: osuApiBlocked,
			pid: process.pid,
			cpuSeconds: cpuSeconds,
			eventLoopUtilization: Number.isFinite(eluDiff.utilization) ? eluDiff.utilization : 0,
			gcMaxPauseMs: Math.round(gcMaxPauseMs),
			gcPauseSeconds: gcPauseTotalMs / 1000,
		});

		maxLagMs = 0;
		gcMaxPauseMs = 0;
		gcPauseTotalMs = 0;
	}
}

// A failure in the diagnostics must never take a shard down
function startShardReporter(client) {
	try {
		startShardReporterUnsafe(client);
	} catch (e) {
		// eslint-disable-next-line no-console
		console.warn('shardMetrics.js | could not start the shard reporter', e.message);
	}
}

function registerManagerMetricsUnsafe({ promClient, register, DBProcessQueue }) {
	const { Op } = require('sequelize');

	// shardId -> time of the last report
	const lastReport = new Map();

	const makeGauge = (name, help) => {
		const gauge = new promClient.Gauge({ name, help, labelNames: ['shard'] });
		register.registerMetric(gauge);
		return gauge;
	};

	const eventLoopLag = makeGauge('shard_event_loop_lag_max_ms', 'Max event loop lag in the last report interval, per shard');
	const wsStatus = makeGauge('shard_ws_status', 'discord.js ws status per shard (0 = ready)');
	const wsPing = makeGauge('shard_ws_ping_ms', 'Gateway ping per shard (-1 = unknown)');
	const rss = makeGauge('shard_rss_bytes', 'Resident set size per shard');
	const heapUsed = makeGauge('shard_heap_used_bytes', 'Heap used per shard');
	const pendingBroadcastEvals = makeGauge('shard_pending_broadcast_evals', 'broadcastEval calls started by this shard that have not settled yet');
	const oldestPendingBroadcastEval = makeGauge('shard_oldest_pending_broadcast_eval_seconds', 'Age of the oldest unsettled broadcastEval call per shard');
	const osuApiBlocked = makeGauge('shard_osu_api_blocked', '1 while the osu! API is locally paused after a 429, per shard');

	const eventLoopUtilization = makeGauge('shard_event_loop_utilization', 'Share of the last report interval the shard event loop was busy (0-1). High = busy JS, low with high lag = process starved of CPU');
	const gcMaxPause = makeGauge('shard_gc_max_pause_ms', 'Longest garbage collection pause in the last report interval, per shard');

	const cpuSeconds = new promClient.Counter({
		name: 'shard_cpu_seconds_total',
		help: 'CPU seconds used by the shard process. rate() * 100 = percent of one core',
		labelNames: ['shard'],
	});
	register.registerMetric(cpuSeconds);

	const gcPauseSeconds = new promClient.Counter({
		name: 'shard_gc_pause_seconds_total',
		help: 'Seconds the shard spent in garbage collection pauses',
		labelNames: ['shard'],
	});
	register.registerMetric(gcPauseSeconds);

	// Operating system process id of each shard (to match a shard to a node.exe in the task manager)
	const processInfo = new promClient.Gauge({
		name: 'shard_process_info',
		help: 'Always 1, the pid label is the operating system process id of the shard',
		labelNames: ['shard', 'pid'],
	});
	register.registerMetric(processInfo);
	const shardPids = new Map();

	const lastReportAge = new promClient.Gauge({
		name: 'shard_last_report_age_seconds',
		help: 'Seconds since a shard last reported metrics. Growing = shard is hung or dead',
		labelNames: ['shard'],
		collect() {
			const now = Date.now();
			for (const [shardId, reportedAt] of lastReport) {
				this.set({ shard: String(shardId) }, (now - reportedAt) / 1000);
			}
		},
	});
	register.registerMetric(lastReportAge);

	const gatewayEvents = new promClient.Counter({
		name: 'shard_gateway_events_total',
		help: 'Gateway events (disconnects, reconnects, resumes, errors, invalidated sessions, heartbeat problems) per shard',
		labelNames: ['shard', 'event'],
	});
	register.registerMetric(gatewayEvents);

	// Process queue health (queried by the manager, shared by all shards)
	const queueBeingExecuted = new promClient.Gauge({
		name: 'process_queue_being_executed',
		help: 'Process queue tasks currently flagged as beingExecuted',
	});
	register.registerMetric(queueBeingExecuted);

	const queueDue = new promClient.Gauge({
		name: 'process_queue_due',
		help: 'Process queue tasks that are due but not being executed',
	});
	register.registerMetric(queueDue);

	async function pollQueue() {
		try {
			queueBeingExecuted.set(await DBProcessQueue.count({ where: { beingExecuted: true } }));
			queueDue.set(await DBProcessQueue.count({ where: { beingExecuted: false, date: { [Op.lt]: new Date() } } }));
		} catch (e) {
			// eslint-disable-next-line no-console
			console.warn('shardMetrics.js | pollQueue', e.message);
		}
	}

	pollQueue();
	setInterval(pollQueue, REPORT_INTERVAL_MS).unref();

	// Returns true if the message was a metrics message (so callers can skip further handling)
	function handleMessage(message) {
		if (!message || typeof message !== 'object') {
			return false;
		}

		if (message.type === 'shardMetrics') {
			const labels = { shard: String(message.shardId) };

			lastReport.set(message.shardId, Date.now());
			eventLoopLag.set(labels, message.eventLoopLagMaxMs);
			wsStatus.set(labels, message.wsStatus);
			wsPing.set(labels, message.wsPingMs);
			rss.set(labels, message.rssBytes);
			heapUsed.set(labels, message.heapUsedBytes);
			pendingBroadcastEvals.set(labels, message.pendingBroadcastEvals);
			oldestPendingBroadcastEval.set(labels, message.oldestPendingBroadcastEvalSeconds);
			osuApiBlocked.set(labels, message.osuApiBlocked);

			// Fields added later: ignore reports of an older shard version
			if (Number.isFinite(message.cpuSeconds)) {
				cpuSeconds.inc(labels, Math.max(0, message.cpuSeconds));
			}

			if (Number.isFinite(message.eventLoopUtilization)) {
				eventLoopUtilization.set(labels, message.eventLoopUtilization);
			}

			if (Number.isFinite(message.gcMaxPauseMs)) {
				gcMaxPause.set(labels, message.gcMaxPauseMs);
			}

			if (Number.isFinite(message.gcPauseSeconds)) {
				gcPauseSeconds.inc(labels, Math.max(0, message.gcPauseSeconds));
			}

			if (message.pid && shardPids.get(message.shardId) !== message.pid) {
				if (shardPids.has(message.shardId)) {
					processInfo.remove({ shard: labels.shard, pid: String(shardPids.get(message.shardId)) });
				}

				shardPids.set(message.shardId, message.pid);
				processInfo.set({ shard: labels.shard, pid: String(message.pid) }, 1);
			}

			return true;
		}

		if (message.type === 'shardEvent') {
			gatewayEvents.inc({ shard: String(message.shardId), event: message.event });

			return true;
		}

		return false;
	}

	return { handleMessage };
}

function registerManagerMetrics(options) {
	try {
		const metrics = registerManagerMetricsUnsafe(options);

		return {
			handleMessage(message) {
				try {
					return metrics.handleMessage(message);
				} catch (e) {
					return false;
				}
			},
		};
	} catch (e) {
		// eslint-disable-next-line no-console
		console.warn('shardMetrics.js | could not register the shard metrics', e.message);

		return { handleMessage() { return false; } };
	}
}

module.exports = { startShardReporter, registerManagerMetrics };
