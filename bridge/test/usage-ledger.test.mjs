import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { buildPiUsageEvent, closeUsageStore, recordPiUsage, replaySpool, saveUsageEvent } from "../server/usage-ledger.mjs";
import { addModelUsage, createModelUsage, modelUsageList } from "../server/usage.mjs";
import { profile } from "./names.mjs";

const USER = "6aeb1539c0d293be53e05d50";
const CHAT = "3671c914-1d3b-5cf0-aecf-90f095522854";
const MESSAGE = "f9c088a4-0000-5000-8000-000000000000";
const NO_REPLAY = { files: 0, inserted: 0, already_stored: 0, bad_lines: 0 };
let root;
let spoolNumber = 0;

before(async () => {
	root = await mkdtemp(path.join(os.tmpdir(), "junior-silva-usage-ledger-"));
});

after(async () => {
	await closeUsageStore();
	await rm(root, { recursive: true, force: true });
});

const newSpool = () => path.join(root, `spool-${++spoolNumber}`);

// A request's metering as the bridge has it after a Pi run with two model calls. The first one's answer
// text is there to prove that no record ever holds it.
function meteringWithCalls() {
	const pi = createModelUsage();
	addModelUsage(pi, { role: "assistant", provider: "anthropic", model: "claude-sonnet-5-5", content: [{ type: "text", text: "SECRET-ANSWER-TEXT" }], usage: { input: 100, output: 40, cacheRead: 900, cacheWrite: 50, reasoning: 10, totalTokens: 1090, cost: { total: 0.01 } } });
	addModelUsage(pi, { role: "assistant", provider: "anthropic", model: "claude-sonnet-5-5", usage: { input: 20, output: 5, totalTokens: 25, cost: { total: 0.002 } } });
	return { requestId: "chatcmpl-test", userId: USER, conversationId: CHAT, messageId: MESSAGE, toolUsage: [], live: createModelUsage(), pi };
}

function piEvent(status = "success", error = undefined) {
	const metering = meteringWithCalls();
	return buildPiUsageEvent(metering, modelUsageList(metering.pi), status, error);
}

// Stands in for a MongoDB collection. Like MongoDB, it refuses an _id it already has.
function fakeCollection() {
	const documents = new Map();
	return {
		documents,
		async insertOne(document) {
			if (documents.has(document._id)) throw Object.assign(new Error("E11000 duplicate key error"), { code: 11000 });
			documents.set(document._id, structuredClone(document));
			return { acknowledged: true, insertedId: document._id };
		},
	};
}

// A database that can't be reached. Its message holds an address, as drivers' messages can.
function brokenCollection() {
	return {
		async insertOne() {
			throw Object.assign(new Error("connect ECONNREFUSED mongodb://usage-user:not-a-real-password@db.example:27017"), { name: "MongoServerSelectionError" });
		},
	};
}

async function spooledEvents(directory) {
	const names = (await readdir(directory)).filter((name) => name.endsWith(".jsonl"));
	const events = [];
	for (const name of names) for (const line of (await readFile(path.join(directory, name), "utf8")).split("\n")) if (line) events.push(JSON.parse(line));
	return { names, events };
}

// What console printed during a test, without printing it.
function captureConsole(t, ...methods) {
	const printed = [];
	for (const method of methods) t.mock.method(console, method, (...args) => printed.push(args.join(" ")));
	return () => printed.join("\n");
}

test("a Pi record has RAG's record fields, the request's IDs and totals, and no text", () => {
	const event = piEvent();
	assert.deepEqual(Object.keys(event), ["schema", "event_id", "time", "product", "service", "caller", "user_id", "conversation_id", "message_id", "request_id", "parent_request_id", "route", "status", "models", "totals", "cost_estimate_usd"]);
	assert.match(event.event_id, /^[a-f0-9]{32}$/);
	assert.match(event.time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
	const { event_id, time, ...rest } = event;
	assert.deepEqual(rest, {
		schema: 1,
		// Each agent has its own product name (OD6).
		product: profile.usageProduct,
		service: "pi",
		caller: "librechat",
		user_id: USER,
		conversation_id: CHAT,
		message_id: MESSAGE,
		request_id: "chatcmpl-test",
		parent_request_id: null,
		route: "pi",
		status: "success",
		models: [{ provider: "anthropic", model: "claude-sonnet-5-5", reported_models: [], calls: 2, input: 120, cached_input: 900, cache_write: 50, output: 45, thinking: 10, cost_estimate_usd: 0.012 }],
		totals: { calls: 2, input: 120, cached_input: 900, cache_write: 50, output: 45, thinking: 10 },
		cost_estimate_usd: 0.012,
	});
	assert.doesNotMatch(JSON.stringify(event), /SECRET-ANSWER-TEXT/);
});

test("only a failure keeps its kind, and never its message", () => {
	const failed = piEvent("failed", new Error("Pi exited with code 1 (crash): /data/users/x/chats/y SECRET-DETAIL"));
	assert.equal(failed.error_type, "Error");
	assert.doesNotMatch(JSON.stringify(failed), /SECRET-DETAIL|\/data\/users/);
	assert.equal(piEvent("failed", Object.assign(new Error("No slot"), { busy: true })).error_type, "busy");
	assert.equal(piEvent("stopped", new Error("The run was stopped")).error_type, undefined);
});

test("a record goes to MongoDB, with its event ID as its _id", async () => {
	const collection = fakeCollection();
	const spoolDir = newSpool();
	const event = piEvent();
	assert.equal(await saveUsageEvent(event, { collection, spoolDir }), "mongodb");
	assert.deepEqual(collection.documents.get(event.event_id), { _id: event.event_id, ...event });
	assert.equal(existsSync(spoolDir), false, "nothing spooled");
});

test("when MongoDB fails or isn't set up, the record goes to the month's spool file, and the log holds no address", async (t) => {
	const printed = captureConsole(t, "warn");
	const spoolDir = newSpool();
	const first = piEvent();
	const second = piEvent("stopped");
	assert.equal(await saveUsageEvent(first, { collection: brokenCollection(), spoolDir }), "spool");
	assert.equal(await saveUsageEvent(second, { collection: null, spoolDir }), "spool");

	const { names, events } = await spooledEvents(spoolDir);
	assert.deepEqual(names, [`usage-${first.time.slice(0, 7)}.jsonl`]);
	assert.deepEqual(events, [first, second]);
	assert.match(printed(), /MongoServerSelectionError/);
	assert.doesNotMatch(printed(), /not-a-real-password|db\.example/);
});

test("the real driver: an unreachable MongoDB means the spool, within its timeouts", async (t) => {
	const printed = captureConsole(t, "warn");
	const before = { uri: process.env.USAGE_MONGO_URI, db: process.env.USAGE_MONGO_DB };
	t.after(async () => {
		await closeUsageStore();
		for (const [name, value] of [["USAGE_MONGO_URI", before.uri], ["USAGE_MONGO_DB", before.db]]) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
	const spoolDir = newSpool();
	process.env.USAGE_MONGO_URI = "";
	assert.equal(await saveUsageEvent(piEvent(), { spoolDir }), "spool", "no MongoDB set up");

	// Nothing listens on port 1.
	process.env.USAGE_MONGO_URI = "mongodb://usage-user:not-a-real-password@127.0.0.1:1/?directConnection=true";
	process.env.USAGE_MONGO_DB = "usage_test";
	const started = Date.now();
	assert.equal(await saveUsageEvent(piEvent(), { spoolDir }), "spool");
	assert.ok(Date.now() - started < 10_000, "gave up within its timeouts");
	assert.equal((await spooledEvents(spoolDir)).events.length, 2);
	assert.doesNotMatch(printed(), /not-a-real-password|usage-user/);
});

test("replay stores each spooled record once, and keeps the replayed file", async () => {
	const spoolDir = newSpool();
	const first = piEvent();
	const second = piEvent();
	await saveUsageEvent(first, { collection: null, spoolDir });
	await saveUsageEvent(second, { collection: null, spoolDir });
	await writeFile(path.join(spoolDir, `usage-${first.time.slice(0, 7)}.jsonl`), "not a record\n{}\n", { flag: "a" });
	const collection = fakeCollection();
	// A write that timed out after MongoDB had stored it, so it was spooled too.
	await collection.insertOne({ _id: second.event_id, ...second });

	assert.deepEqual(await replaySpool({ collection, spoolDir }), { files: 1, inserted: 1, already_stored: 1, bad_lines: 2 });
	assert.deepEqual(collection.documents.get(first.event_id), { _id: first.event_id, ...first });
	const left = await readdir(spoolDir);
	assert.equal(left.length, 1);
	assert.match(left[0], /^usage-\d{4}-\d{2}\.jsonl\.replayed-\d{8}T\d{9}Z$/);
	assert.deepEqual(await replaySpool({ collection, spoolDir }), NO_REPLAY, "a second replay finds nothing new");
});

test("replay picks up a file that a stopped replay left, and needs MongoDB", async () => {
	const spoolDir = newSpool();
	await mkdir(spoolDir);
	const event = piEvent();
	await writeFile(path.join(spoolDir, "usage-2026-10.jsonl.replaying"), `${JSON.stringify(event)}\n`);
	const collection = fakeCollection();
	assert.deepEqual(await replaySpool({ collection, spoolDir }), { ...NO_REPLAY, files: 1, inserted: 1 });
	await assert.rejects(replaySpool({ collection: null, spoolDir }), /^Error: Set USAGE_MONGO_URI and USAGE_MONGO_DB to replay the spool$/);
	assert.deepEqual(await replaySpool({ collection, spoolDir: path.join(root, "no-spool-yet") }), NO_REPLAY);
});

test("recordPiUsage writes once per request, and only when Pi made a model call", async () => {
	const spoolDir = newSpool();
	const metering = meteringWithCalls();
	await recordPiUsage(metering, "success", undefined, { collection: null, spoolDir });
	await recordPiUsage(metering, "failed", new Error("a later error"), { collection: null, spoolDir });
	const { events } = await spooledEvents(spoolDir);
	assert.deepEqual(events.map((event) => event.status), ["success"]);

	const busy = { requestId: "chatcmpl-busy", userId: USER, conversationId: CHAT, messageId: null, toolUsage: [], live: createModelUsage() };
	const busySpool = newSpool();
	await recordPiUsage(busy, "failed", Object.assign(new Error("No slot"), { busy: true }), { collection: null, spoolDir: busySpool });
	assert.equal(existsSync(busySpool), false, "no model call, no record");
	await recordPiUsage(undefined, "failed");
});

test("Pi's live events stand in when the session's lines weren't read", async () => {
	const spoolDir = newSpool();
	const metering = meteringWithCalls();
	metering.live = metering.pi;
	delete metering.pi;
	await recordPiUsage(metering, "stopped", new Error("The run was stopped"), { collection: null, spoolDir });
	const { events } = await spooledEvents(spoolDir);
	assert.equal(events[0].status, "stopped");
	assert.equal(events[0].totals.calls, 2);
});

test("recordPiUsage never fails, even when neither MongoDB nor the spool can take the record", async (t) => {
	const printed = captureConsole(t, "warn", "error");
	const notAFolder = path.join(root, "not-a-folder");
	await writeFile(notAFolder, "");
	await recordPiUsage(meteringWithCalls(), "success", undefined, { collection: brokenCollection(), spoolDir: path.join(notAFolder, "spool") });
	assert.match(printed(), /usage event not saved \(Error\)/);
	assert.doesNotMatch(printed(), /not-a-real-password|db\.example/);
});
