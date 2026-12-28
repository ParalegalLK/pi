import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

// Set before the chat modules load: they read where the chats' folders are once.
// Each agent reads these settings by its own name (names.mjs), so this test runs for every agent that has document_read.
const { setting } = await import("./names.mjs");
const dataRoot = await mkdtemp(path.join(os.tmpdir(), "document-read-"));
process.env[setting("JUNIOR_SILVA_DATA_ROOT")] = dataRoot;
process.env[setting("JUNIOR_SILVA_ARTIFACT_ROOT")] = path.join(dataRoot, "artifacts");
delete process.env[setting("JS_NATIVE_DEV")];

const { createChatFolders, runInChat } = await import("../core/chat-scope.mjs");
const { simplePdf } = await import("./fixtures/simple-pdf.mjs");
const { dispatchMcpRequest, mcpTools } = await import("../mcp/server.mjs");
const { readDocument } = await import("../services/document-parser.mjs");

// A fake document parser: every upload is ready at once. "long" content gives a 5-page Markdown of
// about 6,000 characters; anything else a short one.
const KEY = "test-parser-key";
const LONG = Array.from({ length: 5 }, (_, page) => `[Page ${page + 1}/5]\n\n# Part ${page + 1}\n\n${`Clause ${page + 1}.1 The Lessee shall pay the rent on the first day of each month. `.repeat(20)}`).join("\n\n");
const SHORT = "[Page 1/1]\n\n# NOTICE\n\nThe meeting is on Monday.";
let server;
let uploads;
const jobs = new Map();

async function handle(request, response) {
	const reply = (status, value, type = "application/json") => {
		response.writeHead(status, { "content-type": type });
		response.end(type === "application/json" ? JSON.stringify(value) : value);
	};
	if (request.headers.authorization !== `Bearer ${KEY}`) return reply(401, { detail: "Unauthorized" });
	const url = new URL(request.url, "http://parser.test");
	if (request.method === "POST") {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const form = await new Request("http://parser.test/", { method: "POST", headers: { "content-type": request.headers["content-type"] }, body: Buffer.concat(chunks) }).formData();
		const content = Buffer.from(await form.get("file").arrayBuffer()).toString("latin1");
		uploads += 1;
		const id = randomBytes(16).toString("hex");
		jobs.set(id, content.includes("long") ? LONG : SHORT);
		return reply(202, { id, status: "queued" });
	}
	const [, id, markdown] = url.pathname.match(/^\/v1\/uploads\/([a-f0-9]{32})(\/markdown)?$/) || [];
	if (!jobs.has(id)) return reply(404, { detail: "Upload job not found or expired" });
	if (request.method === "DELETE") return reply(200, { ok: true });
	if (markdown) return reply(200, jobs.get(id), "text/markdown; charset=utf-8");
	return reply(200, { id, status: "ready", token_usage: null });
}

const scopeA = { userHash: "a".repeat(32), chatHash: "c".repeat(32) };
const scopeB = { userHash: "b".repeat(32), chatHash: "d".repeat(32) };
const chatA = { ...scopeA, folders: await createChatFolders(scopeA) };
const chatB = { ...scopeB, folders: await createChatFolders(scopeB) };
const scan = path.join(chatA.folders.uploads, "scan.pdf");
const renamedCopy = path.join(chatA.folders.uploads, "same-scan-renamed.pdf");
const notice = path.join(chatA.folders.uploads, "notice.docx");
const sheet = path.join(chatA.folders.uploads, "figures.xlsx");
const notes = path.join(chatA.folders.uploads, "notes.txt");
const archive = path.join(chatA.folders.uploads, "bundle.zip");
const huge = path.join(chatA.folders.uploads, "huge.pdf");
const localPdf = path.join(chatA.folders.uploads, "text-only.pdf");

before(async () => {
	server = createServer((request, response) => handle(request, response).catch(() => response.end()));
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	await writeFile(scan, "%PDF-1.4 long scan");
	await writeFile(renamedCopy, "%PDF-1.4 long scan");
	await writeFile(notice, "PK short notice");
	await writeFile(sheet, "PK spreadsheet");
	await writeFile(notes, "plain notes");
	await writeFile(archive, "PK zip");
	await writeFile(huge, Buffer.alloc(25 * 1024 * 1024 + 1));
	await writeFile(localPdf, simplePdf("Local text of a lease."));
});

after(async () => {
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
	await rm(dataRoot, { recursive: true, force: true });
});

beforeEach(() => {
	uploads = 0;
	process.env[setting("JUNIOR_SILVA_PARSER_URL")] = `http://127.0.0.1:${server.address().port}/`;
	process.env[setting("JUNIOR_SILVA_PARSER_KEY")] = KEY;
	process.env[setting("JUNIOR_SILVA_PARSER_POLL_MS")] = "5";
});

test("a document is read by the parser, saved whole, and Pi gets its path with a 1,800-character preview", async () => {
	const progress = [];
	const result = await runInChat(chatA, () => readDocument({ file_path: scan }, { onProgress: (note) => progress.push(note) }));
	assert.equal(result.read_by, "document-parser");
	assert.equal(result.reused, false);
	assert.equal(result.pages, 5);
	assert.equal(path.dirname(result.markdown_path), path.join(chatA.folders.artifacts, "parsed"));
	assert.equal(await readFile(result.markdown_path, "utf8"), LONG, "the full Markdown is saved");
	assert.equal(result.characters, LONG.length);
	assert.equal(result.preview, LONG.slice(0, 1800));
	assert.equal(result.preview_is_complete, false);
	assert.match(result.instruction, /only the first 1800 characters\. Read the full text from markdown_path/);
	assert.equal(progress[0], "Reading scan.pdf with the document parser…");
	assert.equal(uploads, 1);
});

test("the same file is read once: asked again, or under another name, the saved Markdown is reused", async () => {
	const again = await runInChat(chatA, () => readDocument({ file_path: scan }));
	const renamed = await runInChat(chatA, () => readDocument({ file_path: renamedCopy }));
	assert.equal(again.reused, true);
	assert.equal(renamed.reused, true);
	assert.equal(renamed.markdown_path, again.markdown_path);
	assert.equal(uploads, 0, "no new parser upload");
});

test("a short document's preview is the whole document", async () => {
	const result = await runInChat(chatA, () => readDocument({ file_path: notice }));
	assert.equal(result.preview, SHORT);
	assert.equal(result.preview_is_complete, true);
	assert.equal(result.instruction, "The preview is the whole document.");
});

test("text files, unsupported types, files over 25 MB and another chat's files are refused, before the parser", async () => {
	await assert.rejects(runInChat(chatA, () => readDocument({ file_path: notes })), /already text: read it directly/);
	await assert.rejects(runInChat(chatA, () => readDocument({ file_path: archive })), /can't read \.zip/);
	await assert.rejects(runInChat(chatA, () => readDocument({ file_path: huge })), /larger than the document parser's 25 MB limit/);
	await assert.rejects(runInChat(chatB, () => readDocument({ file_path: scan })), /File not found in this chat/);
	await assert.rejects(runInChat(chatA, () => readDocument({})), /Give file_path/);
	assert.equal(uploads, 0);
});

test("without the parser, PDF, DOCX and images are read locally and said so; other types need the parser", async () => {
	delete process.env[setting("JUNIOR_SILVA_PARSER_URL")];
	delete process.env[setting("JUNIOR_SILVA_PARSER_KEY")];
	const result = await runInChat(chatA, () => readDocument({ file_path: localPdf }));
	assert.equal(result.read_by, "local");
	assert.match(result.markdown_path, /\.local\.md$/);
	assert.match(await readFile(result.markdown_path, "utf8"), /Local text of a lease\./);
	assert.match(result.instruction, /isn't configured, so this was read locally/);
	await assert.rejects(runInChat(chatA, () => readDocument({ file_path: sheet })), /needs the document parser, which is not configured/);
	assert.equal(uploads, 0);
});

test("the log line has sizes and timing, never the document's text or its name", async () => {
	const lines = [];
	const original = console.log;
	console.log = (...values) => lines.push(values.join(" "));
	try {
		await runInChat(chatA, () => readDocument({ file_path: scan }));
	} finally {
		console.log = original;
	}
	const line = lines.find((value) => value.includes("document_read"));
	assert.match(line, /document_read: document-parser \(reused\), \d+ characters, 5 pages, \d+ ms/);
	assert.doesNotMatch(line, /scan\.pdf|Lessee|Clause/);
});

test("Pi sees document_read in its tool list, and a call returns the preview as text", async () => {
	assert.ok(mcpTools.some((tool) => tool.name === "document_read"));
	const reply = await runInChat(chatA, () => dispatchMcpRequest({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "document_read", arguments: { file_path: notice } } }));
	assert.equal(reply.result.isError, undefined);
	const text = JSON.parse(reply.result.content[0].text);
	assert.equal(text.preview, SHORT);
	assert.equal(reply.result.structuredContent.markdown_path, text.markdown_path);
});
