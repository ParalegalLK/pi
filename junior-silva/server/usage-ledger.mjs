#!/usr/bin/env node
// Usage records for token metering: one record per Junior Silva request, with what its Pi runs used per
// model. RAG Chat Server writes its own record for each research call, with this record's request_id as its
// parent_request_id, so a request's whole usage is the two together. A record holds IDs and numbers, never
// any chat text. The fields are RAG Chat Server's (scripts/usage_store.py).
//
// Records go to MongoDB (USAGE_MONGO_URI, USAGE_MONGO_DB, USAGE_MONGO_COLLECTION), where RAG's go. When
// MongoDB isn't set up, or a write fails, a record goes to the month's spool file instead, so none is lost.
// Send the spool to MongoDB later with:
//
//     node junior-silva/server/usage-ledger.mjs replay
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { MongoClient } from "mongodb";
import { dataRoot, env } from "../core/environment.mjs";
import { modelUsageList, roundUsd } from "./usage.mjs";

const SCHEMA_VERSION = 1;
const TOTAL_KEYS = ["calls", "input", "cached_input", "cache_write", "output", "thinking"];
const SPOOL_FILE = /^usage-\d{4}-\d{2}\.jsonl$/;
// MongoDB's error for an _id that's already stored, as on a second replay.
const DUPLICATE_KEY = 11000;

let client;
let clientUri;

// Outside every chat's folders, like the traces, so no Pi can read it: /data/usage-spool in Docker.
export function usageSpoolDir() {
	return path.resolve(env("USAGE_SPOOL_DIR", path.join(dataRoot, "usage-spool")));
}

// The usage collection, or undefined when MongoDB isn't set up. The client connects on its first write, with
// short timeouts, so a database that's down fails fast and the spool takes over.
export function usageCollection() {
	const uri = env("USAGE_MONGO_URI");
	const database = env("USAGE_MONGO_DB");
	if (!uri || !database) return undefined;
	if (!client || clientUri !== uri) {
		void client?.close().catch(() => {});
		client = new MongoClient(uri, { serverSelectionTimeoutMS: 3000, connectTimeoutMS: 3000, socketTimeoutMS: 5000 });
		clientUri = uri;
	}
	return client.db(database).collection(env("USAGE_MONGO_COLLECTION", "usage_events"));
}

// Closes the MongoDB client, so a command or a test can end.
export async function closeUsageStore() {
	const open = client;
	client = undefined;
	clientUri = undefined;
	await open?.close();
}

// One record for a Junior Silva request. metering is the request's own (server/openai.mjs), and models is
// modelUsageList()'s. Only a failure's kind is kept: its message can hold paths or Pi's output.
export function buildPiUsageEvent(metering, models, status, error) {
	const event = {
		schema: SCHEMA_VERSION,
		event_id: randomUUID().replaceAll("-", ""),
		time: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
		product: "junior-silva",
		service: "pi",
		caller: "librechat",
		user_id: metering.userId,
		conversation_id: metering.conversationId,
		message_id: metering.messageId ?? null,
		request_id: metering.requestId,
		parent_request_id: null,
		route: "pi",
		status,
		models,
		totals: Object.fromEntries(TOTAL_KEYS.map((key) => [key, models.reduce((sum, model) => sum + model[key], 0)])),
		// Pi's own estimate, from its model catalog's prices. Billing will use our own price list (metering CD3).
		cost_estimate_usd: roundUsd(models.reduce((sum, model) => sum + model.cost_estimate_usd, 0)),
	};
	if (status === "failed") event.error_type = String(error?.busy ? "busy" : error?.name || "Error").slice(0, 100);
	return event;
}

// Returns false when the record was already stored.
async function insertUsageEvent(collection, event) {
	try {
		await collection.insertOne({ _id: event.event_id, ...event });
		return true;
	} catch (error) {
		if (error?.code === DUPLICATE_KEY) return false;
		throw error;
	}
}

// Writes one record to MongoDB, or to the month's spool file when MongoDB isn't set up or fails, and says
// which. Tests pass collection (null for none) and spoolDir.
export async function saveUsageEvent(event, { collection, spoolDir = usageSpoolDir() } = {}) {
	try {
		const target = collection === undefined ? usageCollection() : collection;
		if (target) {
			await insertUsageEvent(target, event);
			return "mongodb";
		}
	} catch (error) {
		// Only the error's type: a driver's message can hold the database's address.
		console.warn(`[junior-silva-v2] Usage store: MongoDB write failed (${error?.name || "Error"}), using the spool file`);
	}
	await mkdir(spoolDir, { recursive: true, mode: 0o700 });
	await appendFile(path.join(spoolDir, `usage-${event.time.slice(0, 7)}.jsonl`), `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600 });
	return "spool";
}

// Records what Pi used for one request, once. It returns at once and writes in the background, and its
// promise never fails, so a slow or broken store can't delay or break an answer. A request whose Pi made no
// model call, such as one that got the busy answer, has nothing to record.
export function recordPiUsage(metering, status, error, options) {
	if (!metering || metering.recorded) return Promise.resolve();
	metering.recorded = true;
	let event;
	try {
		const models = modelUsageList(metering.pi ?? metering.live);
		if (!models.length) return Promise.resolve();
		event = buildPiUsageEvent(metering, models, status, error);
	} catch (caught) {
		console.error(`[junior-silva-v2] Request ${metering.requestId}: usage event not built (${caught?.name || "Error"})`);
		return Promise.resolve();
	}
	return saveUsageEvent(event, options).then(
		(where) => console.log(`[junior-silva-v2] Request ${event.request_id}: usage event ${event.event_id.slice(0, 8)} -> ${where} (calls=${event.totals.calls})`),
		(caught) => console.error(`[junior-silva-v2] Request ${event.request_id}: usage event not saved (${caught?.name || "Error"})`),
	);
}

// Sends every spooled record to MongoDB. Each file is renamed to *.replaying first, so new records start a
// fresh file, and to *.replayed-<time> when it's done, kept for audit. Records already stored are skipped, so
// a replay that stops part-way can be run again: it picks its *.replaying file up.
export async function replaySpool({ collection = usageCollection(), spoolDir = usageSpoolDir() } = {}) {
	if (!collection) throw Object.assign(new Error("Set USAGE_MONGO_URI and USAGE_MONGO_DB to replay the spool"), { ownMessage: true });
	const counts = { files: 0, inserted: 0, already_stored: 0, bad_lines: 0 };
	let names;
	try {
		names = await readdir(spoolDir);
	} catch (error) {
		if (error?.code === "ENOENT") return counts;
		throw error;
	}
	for (const name of names.filter((name) => SPOOL_FILE.test(name))) await rename(path.join(spoolDir, name), path.join(spoolDir, `${name}.replaying`));
	const working = (await readdir(spoolDir)).filter((name) => name.endsWith(".replaying") && SPOOL_FILE.test(name.slice(0, -".replaying".length))).sort();
	for (const name of working) {
		const file = path.join(spoolDir, name);
		for (const line of (await readFile(file, "utf8")).split(/\r?\n/)) {
			if (!line.trim()) continue;
			let event;
			try { event = JSON.parse(line); } catch { event = undefined; }
			if (typeof event?.event_id !== "string") {
				counts.bad_lines += 1;
				continue;
			}
			if (await insertUsageEvent(collection, event)) counts.inserted += 1;
			else counts.already_stored += 1;
		}
		await rename(file, path.join(spoolDir, name.replace(/\.replaying$/, `.replayed-${new Date().toISOString().replace(/[-:.]/g, "")}`)));
		counts.files += 1;
	}
	return counts;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	if (process.argv[2] !== "replay") {
		console.error("Usage: node junior-silva/server/usage-ledger.mjs replay");
		process.exitCode = 2;
	} else {
		try {
			const counts = await replaySpool();
			console.log(`replay: ${Object.entries(counts).map(([key, value]) => `${key}=${value}`).join(", ")}`);
		} catch (error) {
			// Our own message names settings, never values. A driver's message can hold the address, so only its type.
			console.error(`replay failed: ${error?.ownMessage ? error.message : error?.name || "Error"}`);
			process.exitCode = 1;
		} finally {
			await closeUsageStore();
		}
	}
}
