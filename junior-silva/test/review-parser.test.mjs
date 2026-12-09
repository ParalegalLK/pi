import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

// Set before the chat modules load: they read where the chats' folders are once.
const dataRoot = await mkdtemp(path.join(os.tmpdir(), "junior-silva-review-parser-"));
process.env.JUNIOR_SILVA_DATA_ROOT = dataRoot;
process.env.JUNIOR_SILVA_ARTIFACT_ROOT = path.join(dataRoot, "artifacts");
delete process.env.JS_NATIVE_DEV;

const { createChatFolders, runInChat } = await import("../core/chat-scope.mjs");
const { buildReviewPacket, extractDocument, extractDocumentText } = await import("../core/document-text.mjs");
const { finalizeReviewDocument, prepareReviewDocumentSet } = await import("../core/native-review.mjs");
const { readDocument } = await import("../services/document-parser.mjs");
const { simplePdf } = await import("./fixtures/simple-pdf.mjs");

// A fake document parser. The uploaded bytes pick the Markdown: a scanned service agreement, a Word
// file with tracked edits and comments, or an OpenDocument annex.
const KEY = "test-parser-key";
const SCAN = "[Page 1/2]\n\n# SERVICE AGREEMENT\n\n1. Scope\nThe Supplier shall deliver the services.\n\n[Page 2/2]\n\n6.1 Ownership\nThe Supplier assigns all existing tools to the Client.\n";
const TRACKED = "4.2 Liability\nThe Processor has **unlimited** liability for all losses.\n\n# Edit History\n\n- Deleted: The Processor's liability is capped at the fees.\n\n# Comments\n\n- Client: please review the cap.\n";
const ANNEX = "| Service | Level |\n|---|---|\n| Support | 24 hours |\n";
let server;
let uploads;
const jobs = new Map();

async function handle(request, response) {
	const reply = (status, value, type = "application/json") => {
		response.writeHead(status, { "content-type": type });
		response.end(type === "application/json" ? JSON.stringify(value) : value);
	};
	if (request.headers.authorization !== `Bearer ${KEY}`) return reply(401, { detail: "Unauthorized" });
	if (request.method === "POST") {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const form = await new Request("http://parser.test/", { method: "POST", headers: { "content-type": request.headers["content-type"] }, body: Buffer.concat(chunks) }).formData();
		const content = Buffer.from(await form.get("file").arrayBuffer()).toString("latin1");
		uploads += 1;
		const id = randomBytes(16).toString("hex");
		jobs.set(id, content.includes("tracked") ? TRACKED : content.includes("annex") ? ANNEX : SCAN);
		return reply(202, { id, status: "queued" });
	}
	const [, id, markdown] = new URL(request.url, "http://parser.test").pathname.match(/^\/v1\/uploads\/([a-f0-9]{32})(\/markdown)?$/) || [];
	if (!jobs.has(id)) return reply(404, { detail: "Upload job not found or expired" });
	if (request.method === "DELETE") return reply(200, { ok: true });
	if (markdown) return reply(200, jobs.get(id), "text/markdown; charset=utf-8");
	return reply(200, { id, status: "ready", token_usage: null });
}

const scope = { userHash: "a".repeat(32), chatHash: "c".repeat(32) };
const chat = { ...scope, folders: await createChatFolders(scope) };
// The scan's bytes aren't a readable PDF, so only the parser can read it, as with a real scan.
const scan = path.join(chat.folders.uploads, "service-agreement-scan.pdf");
const contract = path.join(chat.folders.uploads, "dpa.docx");
const annex = path.join(chat.folders.uploads, "annex.odt");
const textPdf = path.join(chat.folders.uploads, "text-only.pdf");
const inChat = (task) => runInChat(chat, task);

before(async () => {
	server = createServer((request, response) => handle(request, response).catch(() => response.end()));
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	await writeFile(scan, "%PDF-1.4 scan with no text layer");
	await writeFile(contract, "PK tracked");
	await writeFile(annex, "PK annex");
	await writeFile(textPdf, simplePdf("A plain lease."));
});

after(async () => {
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
	await rm(dataRoot, { recursive: true, force: true });
});

beforeEach(() => {
	uploads = 0;
	process.env.JUNIOR_SILVA_PARSER_URL = `http://127.0.0.1:${server.address().port}/`;
	process.env.JUNIOR_SILVA_PARSER_KEY = KEY;
	process.env.JUNIOR_SILVA_PARSER_POLL_MS = "5";
});

test("the reviewer reads a scan through the parser, as plain text, and only once", async () => {
	const first = await inChat(() => extractDocument(scan));
	assert.equal(first.method, "document-parser");
	assert.equal(first.text, "SERVICE AGREEMENT\n\n1. Scope\nThe Supplier shall deliver the services.\n\n6.1 Ownership\nThe Supplier assigns all existing tools to the Client.");
	await inChat(() => extractDocumentText(scan));
	await inChat(() => extractDocumentText(scan));
	assert.equal(uploads, 1, "later reads reuse the saved reading");
	const read = await inChat(() => readDocument({ file_path: scan }));
	assert.equal(read.reused, true, "document_read shares the same reading");
	assert.equal(uploads, 1);
});

test("Word tracked edits and comments are context in the packet, never anchor text", async () => {
	const { text, context } = await inChat(() => extractDocument(contract));
	assert.equal(text, "4.2 Liability\nThe Processor has unlimited liability for all losses.");
	assert.match(context, /^# Edit History/);
	const packet = await inChat(() => buildReviewPacket([contract, annex], contract));
	const [body, tracked] = packet.split("## Tracked edits and comments in dpa.docx (context only; not anchorable wording)");
	assert.ok(tracked, "the packet has the context section");
	assert.doesNotMatch(body, /capped at the fees/);
	assert.match(tracked, /### Edit History[\s\S]*capped at the fees[\s\S]*### Comments/);
	assert.match(packet, /# Document 2: annex\.odt \(RELATED DOCUMENT \/ ANNEXURE\)\n\nService\nLevel\nSupport\n24 hours/);
});

test("a scanned agreement can be reviewed end to end, with its comment placed, and one parser run", async () => {
	const prepared = await inChat(() => prepareReviewDocumentSet({ file_path: scan, user_context: "Please give an immediate chat-only review." }));
	assert.ok(prepared.clause_inventory.some((item) => item.clause_number === "6.1"));
	const result = await inChat(() => finalizeReviewDocument({
		review_context_file: prepared.review_context_file,
		perspective: "Supplier",
		findings: [{ clause_number: "6.1", anchor_text: "The Supplier assigns all existing tools to the Client.", category: "commercial", severity: "material commercial risk", title: "Background tools assigned", explanation: "Existing tools pass to the Client.", recommendation: "Exclude background tools and license them instead." }],
	}));
	assert.equal(result.accepted.length, 1);
	assert.equal(result.annotation_coverage.annotated_count, 1);
	assert.ok((await readFile(result.reviewed_docx.local_path)).subarray(0, 2).equals(Buffer.from("PK")));
	assert.ok(uploads <= 1, `a whole review (several reads of the same scan) needs at most one parser run, not ${uploads}`);
});

test("without the parser, PDFs and DOCX are read locally as before, and formats only the parser reads are refused", async () => {
	delete process.env.JUNIOR_SILVA_PARSER_URL;
	delete process.env.JUNIOR_SILVA_PARSER_KEY;
	const local = await inChat(() => extractDocument(textPdf));
	assert.equal(local.method, "local");
	assert.match(local.text, /A plain lease\./);
	await assert.rejects(inChat(() => extractDocumentText(annex)), /annex\.odt needs the document parser, which is not configured/);
	assert.equal(uploads, 0);
});
