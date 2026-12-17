#!/usr/bin/env node
// The runner (task/plan.md, section 3.10; tasks P3.4 and P3.6). The only part with Docker access: it
// starts and stops Pi containers for the bridge, and keeps their slot networks ready (slots.mjs), and
// nothing else. It holds no keys except its own secret, takes
// only checked inputs, and uses fixed Docker settings (docker-args.mjs). It never reads anything Pi
// writes: Pi's output goes back as raw bytes, with the exit code and the reason as trailers.
import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { agent, settingName } from "../core/environment.mjs";
import { containerName, piRunArgs, RUN_LABEL, RUN_NAME_START } from "./docker-args.mjs";
import { ensureSlot, slotNetwork } from "./slots.mjs";

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const RUN_TOKEN = /^[0-9a-f]{64}$/;
const STOP_ROUTE = /^\/runs\/(chatcmpl-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/stop$/;

function setting(name, fallback) {
	const value = process.env[settingName(name)];
	return value === undefined || value === "" ? fallback : value;
}

function wholeNumber(name, fallback) {
	const value = Number(setting(name, String(fallback)));
	if (!Number.isInteger(value) || value < 0) throw new Error(`${settingName(name)} must be a whole number`);
	return value;
}

function log(message) {
	console.log(`[${agent.sandbox.runnerName}] ${message}`);
}

function refuseToStart(message) {
	console.error(`[${agent.sandbox.runnerName}] ${message}. The runner did not start.`);
	process.exit(1);
}

let config;
try {
	config = {
		secret: setting("JS_RUNNER_SECRET", ""),
		host: setting("JS_RUNNER_HOST", "0.0.0.0"),
		port: wholeNumber("JS_RUNNER_PORT", agent.sandbox.runnerPort),
		maxRunsPerUser: wholeNumber("JS_MAX_RUNS_PER_USER", 2),
		// A reply's container: a minute more than the bridge's own limit (JUNIOR_SILVA_PI_TIMEOUT_MS), so the
		// bridge always ends a reply first.
		runTimeoutMs: wholeNumber("JS_RUN_TIMEOUT_MS", agent.sandbox.runTimeoutMs),
		startTimeoutMs: wholeNumber("JS_START_TIMEOUT_MS", 60_000),
		startGapMs: wholeNumber("JS_START_GAP_MS", 250),
		sweepIntervalMs: wholeNumber("JS_SWEEP_INTERVAL_MS", 60_000),
		docker: setting("JS_DOCKER_BIN", "docker"),
		bridgeContainer: setting("JS_BRIDGE_CONTAINER", agent.sandbox.bridgeContainer),
		// Pi's error output can hold client text, so it's only shown with this, on the laptop.
		debug: setting("JS_RUNNER_DEBUG", "") === "1",
		piSettings: {
			hostDataRoot: setting("JS_HOST_DATA_ROOT", ""),
			image: setting("JS_PI_IMAGE", agent.sandbox.piImage),
			slots: wholeNumber("JS_SLOTS", 3),
			gatewayPort: wholeNumber("JS_GATEWAY_PORT", agent.port + 1),
		},
	};
} catch (error) {
	refuseToStart(error.message);
}
if (config.secret.length < 32) refuseToStart(`${settingName("JS_RUNNER_SECRET")} must be set, with at least 32 characters`);
if (!config.piSettings.hostDataRoot) refuseToStart(`${settingName("JS_HOST_DATA_ROOT")} must be set`);
if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(config.bridgeContainer)) refuseToStart(`${settingName("JS_BRIDGE_CONTAINER")} must be a plain container name`);
try {
	piRunArgs({ requestId: `chatcmpl-${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`, userHash: "0".repeat(32), chatHash: "0".repeat(32), slot: 1, provider: "anthropic", model: "check" }, config.piSettings);
} catch (error) {
	refuseToStart(error.message);
}
const secretDigest = createHash("sha256").update(config.secret).digest();

// Only what the docker command needs. The run token is added for `docker run` alone.
function dockerEnvironment() {
	return {
		PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
		HOME: "/tmp",
		DOCKER_CONFIG: "/tmp/.docker",
		...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
	};
}

// A short docker command, such as info, kill or rm.
function docker(args, timeoutMs = 30_000) {
	return new Promise((resolve) => {
		const child = spawn(config.docker, args, { env: dockerEnvironment(), stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => { stdout += chunk; });
		child.stderr.on("data", (chunk) => { stderr += chunk; });
		const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
		let settled = false;
		const settle = (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ code, stdout, stderr });
		};
		child.on("error", () => settle(-1));
		child.on("close", (code) => settle(code));
	});
}

function reply(res, status, value) {
	const body = JSON.stringify(value);
	res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
	res.end(body);
}

// The secret is compared as fixed-length digests, so the time taken says nothing about it.
function authorized(req) {
	const given = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
	return timingSafeEqual(createHash("sha256").update(given).digest(), secretDigest);
}

// Reads the whole body even when it's too large, so the caller gets the 413 and not a reset connection.
async function readJson(req) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size <= MAX_BODY_BYTES) chunks.push(chunk);
	}
	if (size > MAX_BODY_BYTES) return { status: 413, error: "A run request can be at most 32 MB" };
	try {
		return { body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
	} catch {
		return { status: 400, error: "A run request must be JSON" };
	}
}

// requestId -> { slot, userHash, name, stop }. stop is set once its container is starting.
const runs = new Map();

// slot -> the last check: { ok: true } or { ok: false, problem }
const slotStatus = new Map();

// Makes sure one slot's network is right and the bridge is on it. Logs only what changed.
async function checkSlot(slot) {
	const result = await ensureSlot(slot, { docker, bridgeContainer: config.bridgeContainer });
	for (const change of result.changes ?? []) log(change);
	const before = slotStatus.get(slot);
	if (!result.ok && before?.problem !== result.problem) log(result.problem);
	if (result.ok && before && !before.ok) log(`${slotNetwork(slot)} is ready again`);
	slotStatus.set(slot, result);
	return result;
}

async function checkAllSlots() {
	for (let slot = 1; slot <= config.piSettings.slots; slot += 1) await checkSlot(slot);
}

// Starts are spaced apart, because gVisor sandboxes have been reported to hang when many start at once.
let nextStartAt = 0;
async function waitForStartTurn() {
	const now = Date.now();
	const at = Math.max(now, nextStartAt);
	nextStartAt = at + config.startGapMs;
	if (at > now) await delay(at - now);
}

async function health(res) {
	const [info, image] = await Promise.all([
		docker(["info", "--format", "{{json .Runtimes}}"]),
		docker(["image", "inspect", "--format", "{{.Id}}", config.piSettings.image]),
	]);
	const runsc = info.code === 0 && /"runsc"\s*:/.test(info.stdout);
	const imagePresent = image.code === 0;
	const checked = [...slotStatus.values()];
	const slotsReady = checked.filter((status) => status.ok).length;
	const problems = checked.filter((status) => !status.ok).map((status) => status.problem);
	const ready = runsc && imagePresent && slotsReady === config.piSettings.slots;
	reply(res, ready ? 200 : 503, { runsc, image: imagePresent, slots: config.piSettings.slots, slotsReady, slotsInUse: runs.size, problems });
}

async function startRun(req, res) {
	const request = await readJson(req);
	if (request.error) return reply(res, request.status, { error: request.error });
	const { requestId, userHash, chatHash, slot, runToken, provider, model, thinking, prompt } = request.body ?? {};
	if (typeof runToken !== "string" || !RUN_TOKEN.test(runToken)) return reply(res, 400, { error: "runToken must be 64 hex characters" });
	if (typeof prompt !== "string" || !prompt) return reply(res, 400, { error: "prompt is required" });
	let args;
	try {
		args = piRunArgs({ requestId, userHash, chatHash, slot, provider, model, thinking }, config.piSettings);
	} catch (error) {
		return reply(res, 400, { error: error.message });
	}
	const active = [...runs.values()];
	if (runs.has(requestId)) return reply(res, 409, { error: "This request is already running" });
	if (active.some((run) => run.slot === slot)) return reply(res, 409, { error: "This slot is busy" });
	if (active.filter((run) => run.userHash === userHash).length >= config.maxRunsPerUser) return reply(res, 429, { error: "This user already has the most runs allowed at once" });
	const run = { slot, userHash, name: containerName(requestId) };
	runs.set(requestId, run);

	let bridgeLeft = false;
	res.once("close", () => { bridgeLeft = true; });
	// The bridge may have dropped off this slot, for example after its container was recreated.
	const slotReady = await checkSlot(slot);
	if (!slotReady.ok) {
		runs.delete(requestId);
		return reply(res, 503, { error: slotReady.problem });
	}
	await waitForStartTurn();
	if (bridgeLeft) {
		runs.delete(requestId);
		return;
	}

	const started = Date.now();
	log(`run ${requestId} started on slot ${slot}`);
	res.writeHead(200, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store", Trailer: "X-Run-Exit, X-Run-Reason" });
	const child = spawn(config.docker, args, { env: { ...dockerEnvironment(), JS_RUN_TOKEN: runToken }, stdio: ["pipe", "pipe", "pipe"] });
	child.stdin.on("error", () => {});
	child.stdin.end(prompt);

	let reason;
	let sawOutput = false;
	let finished = false;
	let stderrTail = "";
	let forceTimer;
	const stop = (why) => {
		if (reason || finished) return;
		reason = why;
		// Killing the docker command alone would leave the container running.
		void docker(["kill", run.name]);
		forceTimer = setTimeout(() => child.kill("SIGKILL"), 10_000);
	};
	run.stop = stop;
	const startTimer = setTimeout(() => { if (!sawOutput) stop("no-start"); }, config.startTimeoutMs);
	const runTimer = setTimeout(() => stop("timeout"), config.runTimeoutMs);
	res.on("error", () => {});
	res.once("close", () => {
		if (finished) return;
		// Keep reading the docker command's output, so it can't block before the kill lands.
		child.stdout.unpipe(res);
		child.stdout.resume();
		stop("stopped");
	});

	child.stdout.once("data", () => {
		sawOutput = true;
		clearTimeout(startTimer);
	});
	child.stdout.pipe(res, { end: false });
	child.stderr.on("data", (chunk) => {
		if (config.debug) process.stderr.write(`[${agent.sandbox.runnerName}] run ${requestId} stderr: ${chunk}`);
		stderrTail = `${stderrTail}${chunk}`.slice(-2000);
	});

	const finish = (exit) => {
		if (finished) return;
		finished = true;
		clearTimeout(startTimer);
		clearTimeout(runTimer);
		clearTimeout(forceTimer);
		runs.delete(requestId);
		// Exit 125 with no output means Docker itself couldn't start the container, so Pi never ran
		// and this error holds no client text.
		// Docker puts the reason on its first line, and a general help hint after it.
		if (exit === 125 && !sawOutput) log(`run ${requestId} couldn't start: ${stderrTail.split("\n").find((line) => line.trim())?.trim().slice(0, 300) || "no reason given"}`);
		log(`run ${requestId} ended: exit ${exit}, ${reason ?? "done"}, after ${Date.now() - started} ms`);
		if (!res.destroyed && !res.writableEnded) {
			res.addTrailers({ "X-Run-Exit": String(exit), "X-Run-Reason": reason ?? "done" });
			res.end();
		}
	};
	child.on("error", () => finish(127));
	child.on("close", (code, signal) => finish(code ?? (signal === "SIGKILL" ? 137 : 143)));
}

// The bridge's Stop. It's answered at once, and the run's own answer then ends with the reason
// "stopped" once the container is gone, so the bridge knows when the slot is really free. A run
// whose container isn't starting yet gets 404: the bridge then hangs up, which also stops it.
function stopRun(res, requestId) {
	const run = runs.get(requestId);
	if (!run?.stop) return reply(res, 404, { error: "No such run is running" });
	log(`run ${requestId}: the bridge asked to stop it`);
	run.stop("stopped");
	reply(res, 202, { stopping: requestId });
}

// Removes Pi containers this runner isn't running: at start all of them, since no run survives a
// runner restart, and later any it lost track of.
async function sweep({ all }) {
	const listed = await docker(["ps", "-a", "--filter", `label=${RUN_LABEL}`, "--format", "{{.Names}}"]);
	if (listed.code !== 0) return;
	const ours = new Set([...runs.values()].map((run) => run.name));
	const names = listed.stdout.split("\n").map((name) => name.trim()).filter((name) => name.startsWith(RUN_NAME_START) && (all || !ours.has(name)));
	if (!names.length) return;
	await docker(["rm", "-f", ...names]);
	log(`removed ${names.length} leftover Pi container${names.length === 1 ? "" : "s"}`);
}

const server = createServer(async (req, res) => {
	try {
		if (!authorized(req)) return reply(res, 401, { error: "The runner secret is missing or wrong" });
		const route = new URL(req.url || "/", "http://runner.invalid").pathname;
		if (req.method === "GET" && route === "/health") return await health(res);
		if (req.method === "POST" && route === "/runs") return await startRun(req, res);
		const stopping = req.method === "POST" && STOP_ROUTE.exec(route);
		if (stopping) return stopRun(res, stopping[1]);
		return reply(res, 404, { error: "Not found" });
	} catch (error) {
		console.error(`[${agent.sandbox.runnerName}] ${error?.stack || error}`);
		if (!res.headersSent) reply(res, 500, { error: "The runner failed" });
		else res.destroy();
	}
});

async function shutdown() {
	server.close();
	await Promise.all([...runs.values()].map((run) => docker(["kill", run.name])));
	process.exit(0);
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

await sweep({ all: true });
await checkAllSlots();
// Every sweep also reconnects the bridge to its slots, for example after its container was recreated.
let maintaining = false;
setInterval(async () => {
	if (maintaining) return;
	maintaining = true;
	try {
		await sweep({ all: false });
		await checkAllSlots();
	} finally {
		maintaining = false;
	}
}, config.sweepIntervalMs).unref();
server.listen(config.port, config.host, () => log(`listening on ${config.host}:${server.address().port}`));
