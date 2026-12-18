import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { parserMarkdown, parserSettings, reviewTextFromMarkdown } from "../core/document-text.mjs";
// Each agent reads the parser settings by its own name, and names itself in the parser's refusal (names.mjs).
import { profile, setting } from "./names.mjs";

// A fake document parser with the /v1/uploads job API. The uploaded file's bytes choose what it does.
const KEY = "test-parser-key";
const MARKDOWN = "[Page 1/1]\n\n# LEASE\n\n| Party | Role |\n|---|---|\n| Silva | Lessor |\n\nRent is **due** monthly, see [the schedule](https://example.test/s).\n";
let server;
let settings;
let seen;
const jobs = new Map();

async function body(request) {
	const chunks = [];
	for await (const chunk of request) chunks.push(chunk);
	return Buffer.concat(chunks);
}

function reply(response, status, value, type = "application/json") {
	response.writeHead(status, { "content-type": type });
	response.end(type === "application/json" ? JSON.stringify(value) : value);
}

async function handle(request, response) {
	const url = new URL(request.url, "http://parser.test");
	seen.requests.push(`${request.method} ${url.pathname}`);
	if (request.headers.authorization !== `Bearer ${KEY}`) return reply(response, 401, { detail: "Unauthorized" });
	if (request.method === "POST" && url.pathname === "/v1/uploads") {
		const form = await new Request("http://parser.test/", { method: "POST", headers: { "content-type": request.headers["content-type"] }, body: await body(request) }).formData();
		const file = form.get("file");
		const scenario = Buffer.from(await file.arrayBuffer()).toString("utf8");
		seen.uploads.push({ filename: file.name, scenario, anonymizer: form.get("anonymizer"), addSepMarkers: form.get("add_sep_markers"), requireComplete: form.get("require_complete") });
		if (scenario === "busy") return reply(response, 429, { detail: "Too many extraction jobs are running" });
		if (scenario === "bad-id") return reply(response, 202, { id: "not-a-job-id", status: "queued" });
		const id = randomBytes(16).toString("hex");
		jobs.set(id, { scenario, checks: 0 });
		return reply(response, 202, { id, status: "queued" });
	}
	const match = url.pathname.match(/^\/v1\/uploads\/([a-f0-9]{32})(\/markdown)?$/);
	const job = match && jobs.get(match[1]);
	if (!job) return reply(response, 404, { detail: "Upload job not found or expired" });
	if (request.method === "DELETE") {
		seen.deleted.push(match[1]);
		return reply(response, 200, { ok: true });
	}
	if (match[2]) return reply(response, 200, job.scenario === "big" ? "x".repeat(1024 * 1024 + 1) : MARKDOWN, "text/markdown; charset=utf-8");
	job.checks += 1;
	const id = match[1];
	// The real parser answers nothing while it extracts: a status check waits until it's done.
	if (job.scenario === "blocked") {
		await new Promise((resolve) => setTimeout(resolve, 150));
		return reply(response, 200, job.checks === 1 ? { id, status: "processing" } : { id, status: "ready", token_usage: null });
	}
	if (job.scenario === "hang") await new Promise((resolve) => setTimeout(resolve, 5_000));
	if (job.scenario === "ready") return reply(response, 200, job.checks === 1 ? { id, status: "queued" } : job.checks === 2 ? { id, status: "processing" } : { id, status: "ready", anonymization_review: null, token_usage: { total_extraction_tokens: 120, pages: 1 } });
	if (job.scenario === "big") return reply(response, 200, { id, status: "ready", token_usage: null });
	if (job.scenario === "error") return reply(response, 200, job.checks === 1 ? { id, status: "processing" } : { id, status: "error", error_code: "extraction_failed" });
	if (job.scenario === "cancelled") return reply(response, 200, { id, status: "cancelled" });
	return reply(response, 200, { id, status: "processing" });
}

before(async () => {
	server = createServer((request, response) => handle(request, response).catch((error) => reply(response, 500, { detail: error.message })));
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
});

after(() => {
	server.closeAllConnections();
	return new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
	seen = { requests: [], uploads: [], deleted: [] };
	settings = { base: new URL(`http://127.0.0.1:${server.address().port}/`), key: KEY, timeoutMs: 5_000, pollMs: 5, progressMs: 60_000 };
});

test("a document is sent with the key, checked until ready, read, and its job deleted", async () => {
	const result = await parserMarkdown("/data/uploads/u/c/Client Lease.pdf", Buffer.from("ready"), settings);
	assert.equal(result.markdown, MARKDOWN);
	assert.deepEqual(result.tokenUsage, { total_extraction_tokens: 120, pages: 1 });
	assert.deepEqual(seen.uploads, [{ filename: "document.pdf", scenario: "ready", anonymizer: "false", addSepMarkers: "false", requireComplete: "true" }]);
	assert.equal(seen.deleted.length, 1);
	assert.deepEqual(seen.requests.map((line) => line.replace(/[a-f0-9]{32}/, "ID")), ["POST /v1/uploads", "GET /v1/uploads/ID", "GET /v1/uploads/ID", "GET /v1/uploads/ID", "GET /v1/uploads/ID/markdown", "DELETE /v1/uploads/ID"]);
});

test("while the parser answers nothing, the status check waits, and progress notes keep coming", async () => {
	const notes = [];
	const result = await parserMarkdown("Client Lease.pdf", Buffer.from("blocked"), { ...settings, progressMs: 40 }, { onProgress: (note) => notes.push(note) });
	assert.equal(result.markdown, MARKDOWN);
	assert.ok(notes.length >= 3, `progress notes during ~300 ms of silence: ${notes.length}`);
	assert.equal(notes[0], "Still reading Client Lease.pdf…");
	assert.equal(seen.deleted.length, 1);
});

test("a status check still unanswered at the job's deadline ends the read, and the job is deleted", async () => {
	const started = Date.now();
	await assert.rejects(parserMarkdown("scan.pdf", Buffer.from("hang"), { ...settings, timeoutMs: 200 }), /did not finish scan\.pdf in time/);
	assert.ok(Date.now() - started < 2_000, "it stops at the deadline, not when the parser finally answers");
	assert.equal(seen.deleted.length, 1);
});

test("no progress notes after the read ends", async () => {
	const notes = [];
	await parserMarkdown("scan.pdf", Buffer.from("ready"), { ...settings, progressMs: 10 }, { onProgress: (note) => notes.push(note) });
	const count = notes.length;
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.equal(notes.length, count);
});

test("a parser error is explained, and the job is still deleted", async () => {
	await assert.rejects(parserMarkdown("scan.pdf", Buffer.from("error"), settings), /Could not read scan\.pdf: the parser could not extract complete text/);
	assert.equal(seen.deleted.length, 1);
});

test("a cancelled job stops the read, and is deleted", async () => {
	await assert.rejects(parserMarkdown("scan.pdf", Buffer.from("cancelled"), settings), /stopped reading scan\.pdf/);
	assert.equal(seen.deleted.length, 1);
});

test("a read that takes too long stops, and the running job is deleted (which cancels it)", async () => {
	await assert.rejects(parserMarkdown("scan.pdf", Buffer.from("slow"), { ...settings, timeoutMs: 30 }), /did not finish scan\.pdf in time/);
	assert.equal(seen.deleted.length, 1);
});

test("a result above the parser's 1 MB limit is refused, and the job deleted", async () => {
	await assert.rejects(parserMarkdown("scan.pdf", Buffer.from("big"), settings), /exceeds 1 MB/);
	assert.equal(seen.deleted.length, 1);
});

test("a busy parser (429) gets a clear message; there's no job to delete", async () => {
	await assert.rejects(parserMarkdown("scan.pdf", Buffer.from("busy"), settings), /the parser is busy with other documents.*HTTP 429/);
	assert.equal(seen.deleted.length, 0);
});

test("a wrong key is refused (401)", async () => {
	await assert.rejects(parserMarkdown("scan.pdf", Buffer.from("ready"), { ...settings, key: "wrong-key" }), new RegExp(`the parser refused ${profile.name}'s key \\(HTTP 401\\)`));
	assert.equal(seen.uploads.length, 0);
});

test("a job ID that isn't 32 hex characters is never used in a URL", async () => {
	await assert.rejects(parserMarkdown("scan.pdf", Buffer.from("bad-id"), settings), /invalid job ID/);
	assert.equal(seen.requests.length, 1);
});

test("settings: off when not set, defaults when set, and a URL with credentials is refused", () => {
	const saved = { url: process.env[setting("JUNIOR_SILVA_PARSER_URL")], key: process.env[setting("JUNIOR_SILVA_PARSER_KEY")] };
	try {
		delete process.env[setting("JUNIOR_SILVA_PARSER_URL")];
		delete process.env[setting("JUNIOR_SILVA_PARSER_KEY")];
		assert.equal(parserSettings(), undefined);
		process.env[setting("JUNIOR_SILVA_PARSER_URL")] = "http://document-parser:8008";
		assert.equal(parserSettings(), undefined, "the key is needed too");
		process.env[setting("JUNIOR_SILVA_PARSER_KEY")] = KEY;
		const configured = parserSettings();
		assert.equal(configured.base.href, "http://document-parser:8008/");
		assert.equal(configured.timeoutMs, 1_200_000);
		assert.equal(configured.pollMs, 2_000);
		process.env[setting("JUNIOR_SILVA_PARSER_URL")] = "http://user:pass@document-parser:8008/";
		assert.throws(() => parserSettings(), /plain HTTP\(S\) URL/);
	} finally {
		for (const [name, value] of [[setting("JUNIOR_SILVA_PARSER_URL"), saved.url], [setting("JUNIOR_SILVA_PARSER_KEY"), saved.key]]) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});

test("without settings, the client refuses to run", async () => {
	await assert.rejects(parserMarkdown("scan.pdf", Buffer.from("ready"), undefined), /not configured/);
});

test("review text: page markers, heading marks, table rules and inline Markdown are removed", () => {
	const { text, context } = reviewTextFromMarkdown(MARKDOWN);
	assert.equal(text, "LEASE\n\nParty\nRole\nSilva\nLessor\n\nRent is due monthly, see the schedule.");
	assert.equal(context, "");
});

test("review text: tracked edits and comments are kept apart as context, never as anchor text", () => {
	const markdown = "Clause 1 applies.\n\n# Edit History\n\n- deleted: old wording\n\n# Comments\n\n- check this clause\n";
	const { text, context } = reviewTextFromMarkdown(markdown);
	assert.equal(text, "Clause 1 applies.");
	assert.match(context, /^# Edit History/);
	assert.doesNotMatch(text, /old wording/);
});
