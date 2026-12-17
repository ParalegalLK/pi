import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

// Set before the chat modules load: they read where the chats' folders are once.
const dataRoot = await mkdtemp(path.join(os.tmpdir(), "junior-silva-translator-jobs-"));
process.env.JUNIOR_SILVA_DATA_ROOT = dataRoot;
process.env.JUNIOR_SILVA_ARTIFACT_ROOT = path.join(dataRoot, "artifacts");
process.env.JUNIOR_SILVA_PUBLIC_URL = "https://example.test";
process.env.JUNIOR_SILVA_ARTIFACT_SECRET = "test-artifact-secret";
process.env.TRANSLATOR_API_KEY = "test-translator-key";
delete process.env.JS_NATIVE_DEV;

const { createChatFolders, runInChat } = await import("../../../bridge/core/chat-scope.mjs");
const { simplePdf } = await import("../../../bridge/test/fixtures/simple-pdf.mjs");
const { dispatchMcpRequest, mcpTools } = await import("../../../bridge/mcp/server.mjs");
const { documentTranslationStatus, startDocumentTranslation, translateDocument, translatedOutputName, translateText } = await import("../tools/translator.mjs");

const KEY = "test-translator-key";
const NEW_JOB = "11111111-1111-4111-8111-111111111111";
const RUNNING = "22222222-2222-4222-8222-222222222222";
const FINISHING = "33333333-3333-4333-8333-333333333333";
const FAKE_PDF = "44444444-4444-4444-8444-444444444444";
const FAILED = "55555555-5555-4555-8555-555555555555";
const UNKNOWN = "66666666-6666-4666-8666-666666666666";
const PREPARING = "77777777-7777-4777-8777-777777777777";
const DONE_NOW = "88888888-8888-4888-8888-888888888888";
// Done jobs from a translator that meters them: their "done" reply carries the job's usage.
const DONE_WITH_USAGE = "99999999-9999-4999-8999-999999999999";
const ANOTHER_DONE_WITH_USAGE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const JOB_USAGE = { prompt_tokens: 17508, completion_tokens: 7027, total_tokens: 24535, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 6078 } };
// What the one-call tools' stream ends with.
const CHAT_USAGE = { prompt_tokens: 4037, completion_tokens: 164, total_tokens: 4201 };
// How long before the run's limit a translation still running is handed back (services/translator.mjs).
const HAND_BACK_MS = 3 * 60_000;
const METERING = { requestId: "chatcmpl-test-request", userId: "6aeb1539c0d293be53e05d50", conversationId: "3671c914-1d3b-5cf0-aecf-90f095522854", messageId: "f9c088a4-0000-4000-8000-000000000001", toolUsage: [] };

const calls = [];
const checks = new Map();
let server;
let base;

// The translator's answer to GET /agent/translations/{id}. FINISHING is done on its third check, and
// PREPARING goes from preparing (its language being detected) to running to done.
function jobReply(taskId) {
	const seen = (checks.get(taskId) || 0) + 1;
	checks.set(taskId, seen);
	const link = (name) => `${base}/download?file=${encodeURIComponent(`/app/shared/text_outs/lease/${name}`)}`;
	const files = (pdfName) => ({ pdf: link(pdfName), docx: link("lease_translated.docx") });
	if (taskId === PREPARING && seen === 1) return [200, { task_id: taskId, status: "preparing", progress: 0, pages: 201, minutes_running: 0 }];
	if (taskId === PREPARING && seen === 2) return [200, { task_id: taskId, status: "running", progress: 10, pages: 201, minutes_running: 1 }];
	if (taskId === PREPARING) return [200, { task_id: taskId, status: "done", progress: 100, pages: 201, original_filename: "test-201-pages.pdf", target_language: "si", files: files("lease_translated.pdf") }];
	if (taskId === DONE_NOW) return [200, { task_id: taskId, status: "done", progress: 100, pages: 2, original_filename: "Lease Agreement.pdf", target_language: "ta", files: files("lease_translated.pdf") }];
	if (taskId === RUNNING || (taskId === FINISHING && seen < 3)) return [200, { task_id: taskId, status: "running", progress: 50, stage: "Translating HTML blocks", pages: 2, minutes_running: 3 }];
	if (taskId === FINISHING) return [200, { task_id: taskId, status: "done", progress: 100, pages: 2, files: files("lease_translated.pdf") }];
	if (taskId === FAKE_PDF) return [200, { task_id: taskId, status: "done", progress: 100, pages: 2, files: files("conversion_failed.pdf") }];
	if (taskId === DONE_WITH_USAGE || taskId === ANOTHER_DONE_WITH_USAGE) return [200, { task_id: taskId, status: "done", progress: 100, pages: 10, files: files("lease_translated.pdf"), usage: JOB_USAGE }];
	if (taskId === FAILED) return [200, { task_id: taskId, status: "failed", error: "Document exceeds 500 pages." }];
	return [404, { detail: "Unknown translation job, or one older than 24 hours. Start a new translation." }];
}

// A pretend translator with the job routes, and /download as the real one serves it: without the key.
before(async () => {
	server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const url = new URL(req.url, "http://translator.test");
		const text = Buffer.concat(chunks).toString("utf8");
		calls.push({ method: req.method, path: url.pathname, headers: { ...req.headers }, body: text ? JSON.parse(text) : undefined });
		const send = (status, value, type = "application/json") => {
			res.writeHead(status, { "Content-Type": type });
			res.end(type === "application/json" ? JSON.stringify(value) : value);
		};
		if (url.pathname === "/download") {
			const file = url.searchParams.get("file") || "";
			// The translator writes this text into the .pdf when its PDF conversion fails.
			if (file.endsWith("conversion_failed.pdf")) return send(200, "PDF conversion failed.", "application/pdf");
			if (file.endsWith(".pdf")) return send(200, simplePdf("Translated lease"), "application/pdf");
			return send(200, Buffer.from("PK\u0003\u0004 a translated docx"), "application/octet-stream");
		}
		if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { detail: "Invalid API key" });
		if (req.method === "POST" && url.pathname === "/agent/translations") {
			const body = calls.at(-1).body;
			if (body.target_language === "Tamil" && body.file.filename.startsWith("tamil")) return send(400, { detail: "The uploaded document is already in Tamil. I can translate between English, Sinhala, and Tamil." });
			return send(202, { task_id: NEW_JOB, status: "queued", pages: 2, source_language: "en", target_language: "ta" });
		}
		const job = url.pathname.match(/^\/agent\/translations\/([^/]+)$/);
		if (req.method === "GET" && job) return send(...jobReply(job[1]));
		// The one-call tools: a stream that ends with the request's usage, as the translator's does.
		if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Translated test text." }, finish_reason: null }] })}\n\n`);
			res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: CHAT_USAGE })}\n\n`);
			return res.end("data: [DONE]\n\n");
		}
		return send(404, { detail: "Not Found" });
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	base = `http://127.0.0.1:${server.address().port}`;
	process.env.TRANSLATOR_BASE_URL = base;
});

after(async () => {
	await new Promise((resolve) => server.close(resolve));
	await rm(dataRoot, { recursive: true, force: true });
});

const scopeA = { userHash: "a".repeat(32), chatHash: "c".repeat(32) };
const scopeB = { userHash: "b".repeat(32), chatHash: "d".repeat(32) };
const chatA = { ...scopeA, folders: await createChatFolders(scopeA), metering: METERING };
const chatB = { ...scopeB, folders: await createChatFolders(scopeB) };
const lease = path.join(chatA.folders.uploads, "lease-en.pdf");
const tamilNotice = path.join(chatA.folders.uploads, "tamil-notice.pdf");
await writeFile(lease, simplePdf("A lease agreement"));
await writeFile(tamilNotice, simplePdf("A notice in Tamil"));
// The bridge keeps each upload's own name here (server/openai.mjs). The Tamil notice has no entry.
await writeFile(path.join(chatA.folders.uploads, ".manifest.json"), JSON.stringify({ files: { abc123: { filename: "lease-en.pdf", originalName: "Lease Agreement.pdf" } }, sourceIds: {} }));

test("start sends the chat's own file with the key and the user's IDs, and returns the job number at once", async () => {
	calls.length = 0;
	const result = await runInChat(chatA, () => startDocumentTranslation({ file_path: lease, target_language: "Tamil" }));

	assert.deepEqual(
		{ task_id: result.task_id, status: result.status, pages: result.pages, from: result.from, to: result.to },
		{ task_id: NEW_JOB, status: "started", pages: 2, from: "English", to: "Tamil" },
	);
	assert.equal(calls.length, 1);
	const [call] = calls;
	assert.equal(`${call.method} ${call.path}`, "POST /agent/translations");
	assert.equal(call.headers.authorization, `Bearer ${KEY}`);
	assert.equal(call.headers["x-librechat-user-id"], METERING.userId);
	assert.equal(call.headers["x-librechat-conversation-id"], METERING.conversationId);
	assert.equal(call.headers["x-usage-parent-request"], METERING.requestId);
	assert.equal(call.body.file.filename, "lease-en.pdf");
	assert.equal(call.body.original_filename, "Lease Agreement.pdf", "the name the user gave the upload");
	assert.deepEqual(Buffer.from(call.body.file.content_base64, "base64"), await readFile(lease));
	assert.equal(call.body.target_language, "Tamil");
	assert.equal("source_language" in call.body, false, "the translator detects the language unless it's given");
});

test("start refuses another chat's file, and sends nothing", async () => {
	calls.length = 0;
	await assert.rejects(runInChat(chatB, () => startDocumentTranslation({ file_path: lease, target_language: "Tamil" })), /File not found in this chat/);
	assert.equal(calls.length, 0);
});

test("when the translator refuses a document, the error is its own reason", async () => {
	await assert.rejects(runInChat(chatA, () => startDocumentTranslation({ file_path: tamilNotice, target_language: "Tamil" })), /already in Tamil/);
	assert.equal(calls.at(-1).body.original_filename, "tamil-notice.pdf", "an upload the manifest doesn't name keeps its stored name");
});

test("while the job runs, status waits, checks again, and says to keep checking", async () => {
	checks.clear();
	const result = await runInChat(chatA, () => documentTranslationStatus({ task_id: RUNNING }, {}, { waitMs: 250, checkEveryMs: 100 }));

	assert.equal(result.status, "running");
	assert.equal(result.progress, 50);
	assert.equal(result.minutes_running, 3);
	assert.equal(result.keep_checking, true);
	assert.match(result.next_step, /call translator_siriwardena_document_status again/i);
	assert.ok(checks.get(RUNNING) >= 2, "it checked more than once within its wait");
});

test("a job still preparing counts as working, and its files are named after the upload", async () => {
	checks.clear();
	const result = await runInChat(chatA, () => documentTranslationStatus({ task_id: PREPARING }, {}, { waitMs: 5_000, checkEveryMs: 50 }));

	assert.equal(result.status, "done");
	assert.equal(checks.get(PREPARING), 3, "preparing, then running, then done, all in one call");
	assert.deepEqual(result.artifacts.map((item) => item.name).sort(), ["test-201-pages - Sinhala.docx", "test-201-pages - Sinhala.pdf"]);
});

test("only near the run's limit does a translation still running come back with keep_checking false", async () => {
	checks.clear();
	const started = Date.now();
	// The run ends 3 minutes and 300 ms from now, so its hand-back time is 300 ms away.
	const nearItsEnd = { ...chatA, runEndsAt: Date.now() + HAND_BACK_MS + 300 };
	const result = await runInChat(nearItsEnd, () => documentTranslationStatus({ task_id: RUNNING }, {}, { waitMs: 5_000, checkEveryMs: 100 }));

	assert.equal(result.status, "running");
	assert.equal(result.keep_checking, false);
	assert.match(result.next_step, /near its time limit.*task_id/i);
	assert.ok(Date.now() - started < 2_000, "it stopped at the hand-back time, not after its whole wait");
});

test("a translation done near the run's limit is still delivered", async () => {
	// Its hand-back time has passed already: the one check still finds the job done.
	const pastItsHandBack = { ...chatA, runEndsAt: Date.now() + 1_000 };
	const result = await runInChat(pastItsHandBack, () => documentTranslationStatus({ task_id: DONE_NOW }, {}, { waitMs: 5_000, checkEveryMs: 100 }));

	assert.equal(result.status, "done");
	assert.deepEqual(result.artifacts.map((item) => item.name).sort(), ["Lease Agreement - Tamil.docx", "Lease Agreement - Tamil.pdf"]);
});

test("status returns as soon as the job is done, and delivers the PDF and DOCX", async () => {
	checks.clear();
	const result = await runInChat(chatA, () => documentTranslationStatus({ task_id: FINISHING }, {}, { waitMs: 5_000, checkEveryMs: 50 }));

	assert.equal(result.status, "done");
	assert.equal(checks.get(FINISHING), 3, "it stopped checking once the job was done");
	assert.deepEqual(result.artifacts.map((item) => item.name).sort(), ["lease_translated.docx", "lease_translated.pdf"]);
	for (const artifact of result.artifacts) {
		assert.match(artifact.download_url, /^https:\/\/example\.test\//);
		assert.ok(artifact.local_path.startsWith(path.join(chatA.folders.artifacts, result.operation_id)), "saved in the chat's own artifacts");
	}
	const pdf = await readFile(result.artifacts.find((item) => item.name.endsWith(".pdf")).local_path);
	assert.equal(pdf.subarray(0, 5).toString("latin1"), "%PDF-");
	assert.equal(result.notes, undefined);
});

test("a PDF the translator couldn't make is skipped, and the DOCX still arrives", async () => {
	const result = await runInChat(chatA, () => documentTranslationStatus({ task_id: FAKE_PDF }, {}, { waitMs: 0 }));

	assert.equal(result.status, "done");
	assert.deepEqual(result.artifacts.map((item) => item.name), ["lease_translated.docx"]);
	assert.match(result.notes.join(" "), /PDF couldn't be delivered.*not a valid PDF/);
});

test("a finished job's usage goes into the reply's meter, once per job", async () => {
	const first = { ...METERING, toolUsage: [] };
	const result = await runInChat({ ...chatA, metering: first }, () => documentTranslationStatus({ task_id: DONE_WITH_USAGE }, {}, { waitMs: 0 }));
	assert.equal(result.status, "done");
	assert.deepEqual(first.toolUsage, [JOB_USAGE]);

	// Checked again in a later reply: the files come again, but the tokens were spent once.
	const later = { ...METERING, toolUsage: [] };
	const again = await runInChat({ ...chatA, metering: later }, () => documentTranslationStatus({ task_id: DONE_WITH_USAGE }, {}, { waitMs: 0 }));
	assert.equal(again.status, "done");
	assert.equal(again.artifacts.length, 2);
	assert.deepEqual(later.toolUsage, []);

	// Another job counts on its own.
	await runInChat({ ...chatA, metering: later }, () => documentTranslationStatus({ task_id: ANOTHER_DONE_WITH_USAGE }, {}, { waitMs: 0 }));
	assert.deepEqual(later.toolUsage, [JOB_USAGE]);
});

test("a finished job without usage, from a translator that doesn't meter yet, adds nothing", async () => {
	const metering = { ...METERING, toolUsage: [] };
	const result = await runInChat({ ...chatA, metering }, () => documentTranslationStatus({ task_id: DONE_NOW }, {}, { waitMs: 0 }));
	assert.equal(result.status, "done");
	assert.deepEqual(metering.toolUsage, []);
});

test("the one-call tools send the user's IDs, and add each call's usage to the meter", async () => {
	calls.length = 0;
	const metering = { ...METERING, toolUsage: [] };
	const text = await runInChat({ ...chatA, metering }, () => translateText({ text: "A short test sentence.", target_language: "Tamil" }));
	const document = await runInChat({ ...chatA, metering }, () => translateDocument({ file_path: lease, target_language: "Tamil" }));

	assert.equal(text.translation, "Translated test text.");
	assert.equal(document.response, "Translated test text.");
	assert.deepEqual(metering.toolUsage, [CHAT_USAGE, CHAT_USAGE], "each call's own usage, once");
	assert.equal(calls.length, 2);
	for (const call of calls) {
		assert.equal(`${call.method} ${call.path}`, "POST /v1/chat/completions");
		assert.equal(call.headers["x-usage-caller"], "junior-silva");
		assert.equal(call.headers["x-librechat-user-id"], METERING.userId);
		assert.equal(call.headers["x-librechat-conversation-id"], METERING.conversationId);
		assert.equal(call.headers["x-librechat-message-id"], METERING.messageId);
		assert.equal(call.headers["x-usage-parent-request"], METERING.requestId);
	}
});

test("without a meter, like the native CLI's, the one-call tools send no IDs and still translate", async () => {
	calls.length = 0;
	const text = await runInChat({ ...chatA, metering: undefined }, () => translateText({ text: "A short test sentence.", target_language: "Tamil" }));
	assert.equal(text.translation, "Translated test text.");
	assert.equal(calls[0].headers["x-usage-caller"], undefined);
	assert.equal(calls[0].headers["x-librechat-user-id"], undefined);
});

test("a failed job and an unknown job are real tool errors, with the reason", async () => {
	const check = (taskId) => runInChat(chatA, () => dispatchMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "translator_siriwardena_document_status", arguments: { task_id: taskId } } }));

	const failed = await check(FAILED);
	assert.equal(failed.result.isError, true);
	assert.match(failed.result.content[0].text, /The translation failed: Document exceeds 500 pages/);

	const unknown = await check(UNKNOWN);
	assert.equal(unknown.result.isError, true);
	assert.match(unknown.result.content[0].text, /Start a new translation/);
});

test("a task_id that isn't a job number is refused before anything is sent", async () => {
	calls.length = 0;
	await assert.rejects(runInChat(chatA, () => documentTranslationStatus({ task_id: "../download?file=/etc/passwd" })), /task_id must be the job number/);
	assert.equal(calls.length, 0);
});

test("Pi sees both job tools by their full names, and the one-call document tool is still there", () => {
	const names = mcpTools.map((tool) => tool.name);
	for (const name of ["translator_siriwardena_start_document", "translator_siriwardena_document_status"]) {
		assert.ok(names.includes(name), `${name} is listed`);
		// Pi names an MCP tool mcp__<server>__<tool>, and shortens it with a hash beyond 64 characters.
		assert.ok(`mcp__junior_silva_legal__${name}`.length <= 64, `${name} fits Pi's 64-character limit`);
	}
	const oneCall = mcpTools.find((tool) => tool.name === "translator_siriwardena_translate_document");
	assert.ok(oneCall, "the one-call document tool is kept");
	assert.match(oneCall.description, /prefer translator_siriwardena_start_document/);
});

test("translatedOutputName preserves the extension from the translator file query", () => {
	assert.equal(translatedOutputName({ label: "Download as DOCX", url: "https://example.test/download?file=/app/shared/my%20translation.docx" }), "my translation.docx");
	assert.equal(translatedOutputName({ label: "View as Text", url: "https://example.test/download?file=/app/shared/my-translation.md" }), "my-translation.md");
});

test("translatedOutputName falls back to a typed stable name", () => {
	assert.equal(translatedOutputName({ label: "Download as PDF", url: "https://example.test/download" }, 2), "translated-document-3.pdf");
});
