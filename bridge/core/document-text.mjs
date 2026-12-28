import path from "node:path";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import mammoth from "mammoth";
import pdfParse from "pdf-parse/lib/pdf-parse.js";
import { currentChat, readChatFile } from "./chat-scope.mjs";
import { agent, env, settingName } from "./environment.mjs";

async function docxText(bytes) {
	const result = await mammoth.extractRawText({ buffer: bytes });
	return result.value;
}

// pdf-parse's PDF.js (2017) cuts pieces out of a PDF from the whole memory block behind the bytes
// (makeSubStream uses bytes.buffer). Node often hands over a file as a view into a bigger, shared
// block, so good PDFs failed with "bad XRef entry" or "Command token too long", depending on what
// was read before. A copy holds exactly the file. The import above is the library entry, because
// pdf-parse's package root runs its bundled sample when loaded from ESM (`module.parent` is absent).
export function parsePdf(bytes) {
	return pdfParse(new Uint8Array(bytes));
}

async function pdfText(bytes) {
	return (await parsePdf(bytes)).text;
}

function run(command, args, input) {
	return new Promise((resolve, reject) => {
		const child = execFile(command, args, { windowsHide: true, maxBuffer: 12 * 1024 * 1024 }, (error, stdout, stderr) => {
			if (error) return reject(new Error(String(stderr || error.message).trim()));
			resolve(String(stdout || ""));
		});
		child.stdin.on("error", () => {}); // If the command stops early, it reports that itself.
		child.stdin.end(input);
	});
}

async function imageText(filename, bytes) {
	// Image attachments are evidence too.  The container supplies Tesseract and
	// this deliberately returns only OCR text; the original image stays intact.
	// The bytes go through stdin, so Tesseract never opens a path Pi could swap.
	try {
		return await run("tesseract", ["stdin", "stdout", "-l", "eng"], bytes);
	} catch (error) {
		throw new Error(`Could not OCR ${path.basename(filename)}. Upload a readable PDF/DOCX or a clearer image. ${error.message}`);
	}
}

// The document parser (ParalegalLK/document-parser): file in, Markdown out, through its
// authenticated /v1/uploads job API. It reads scans and images with Gemini OCR, converts legacy
// Sinhala and Tamil fonts, and reports DOCX tracked edits and comments, so Pi never has to read a
// scan with its own model. Only the bridge holds the key and reaches the parser, on a private Docker
// network; Pi's sandbox never does. Ported from Elijah's client in the De Saram Pi
// (junior-de-saram/core/document-text.mjs, bd801bf98).
export const PARSER_FORMATS = new Set([".pdf", ".docx", ".doc", ".odt", ".xls", ".xlsx", ".pptx", ".png", ".jpg", ".jpeg"]);
// The parser refuses a result above this itself (MAX_MARKDOWN_BYTES in its api/uploads.py).
const PARSER_MAX_MARKDOWN_BYTES = 1024 * 1024;
// The parser refuses larger uploads itself (MAX_SOURCE_BYTES in its api/uploads.py).
const PARSER_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const TEXT_EXTENSIONS = new Set([".txt", ".md", ".json"]);

/** The parser's settings, or undefined when it isn't configured (the local readers are used then). */
export function parserSettings() {
	const url = env("JUNIOR_SILVA_PARSER_URL");
	const key = env("JUNIOR_SILVA_PARSER_KEY");
	if (!url || !key) return undefined;
	const base = new URL(url.endsWith("/") ? url : `${url}/`);
	if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error(`${settingName("JUNIOR_SILVA_PARSER_URL")} must be a plain HTTP(S) URL`);
	return {
		base,
		key,
		timeoutMs: Number(env("JUNIOR_SILVA_PARSER_TIMEOUT_MS", "1200000")),
		pollMs: Number(env("JUNIOR_SILVA_PARSER_POLL_MS", "2000")),
		progressMs: 20_000,
	};
}

const parserJobErrors = new Map([
	["extraction_failed", "the parser could not extract complete text (for a scan, some pages may be unreadable)"],
	["preparation_timeout", "the parser timed out"],
]);
const parserRefusals = new Map([
	[401, `the parser refused ${agent.name}'s key`],
	[413, "the file is larger than the parser's 25 MB limit"],
	[429, "the parser is busy with other documents; try again in a minute"],
	[503, "the parser's upload API is switched off"],
]);

/**
 * Send one document to the parser and return { markdown, tokenUsage }. The job is checked until it's
 * ready, and always deleted afterwards, also after an error or a timeout (deleting a running job
 * cancels it). tokenUsage is whatever the parser reports when ready (null today).
 */
export async function parserMarkdown(name, bytes, settings = parserSettings(), { onProgress = () => {} } = {}) {
	if (!settings) throw new Error("The document parser is not configured");
	const file = path.basename(name);
	const headers = { Authorization: `Bearer ${settings.key}` };
	const form = new FormData();
	// The parser picks its reader from the extension and checks the content; the user's filename isn't sent.
	form.set("file", new Blob([bytes]), `document${path.extname(name).toLowerCase()}`);
	form.set("anonymizer", "false");
	form.set("add_sep_markers", "false");
	form.set("require_complete", "true");
	const submitted = await fetch(new URL("v1/uploads", settings.base), { method: "POST", headers, body: form, signal: AbortSignal.timeout(120_000) });
	if (submitted.status !== 202) {
		const detail = (await submitted.json().catch(() => ({})))?.detail;
		const reason = parserRefusals.get(submitted.status) || (typeof detail === "string" ? detail.slice(0, 200) : "it refused the file");
		throw new Error(`Could not read ${file}: ${reason} (HTTP ${submitted.status}).`);
	}
	const { id } = await submitted.json();
	if (!/^[a-f0-9]{32}$/.test(String(id))) throw new Error("The document parser returned an invalid job ID");
	const job = new URL(`v1/uploads/${id}`, settings.base);
	const tooLong = () => new Error(`The document parser did not finish ${file} in time`);
	// The parser extracts on the same thread that answers requests, so while it reads a document it
	// answers nothing, not even a status check (measured: a 5-page scan held one for 10 s). So each
	// check may wait until the job's deadline, and progress notes come from a timer, not from replies.
	const progress = setInterval(() => onProgress(`Still reading ${file}…`), settings.progressMs);
	try {
		const deadline = Date.now() + settings.timeoutMs;
		let status;
		while (true) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw tooLong();
			const response = await fetch(job, { headers, signal: AbortSignal.timeout(remaining) }).catch((error) => {
				throw error?.name === "TimeoutError" ? tooLong() : error;
			});
			if (!response.ok) throw new Error(`The document parser status check failed (HTTP ${response.status})`);
			status = await response.json();
			if (status.status === "ready") break;
			if (status.status === "error") throw new Error(`Could not read ${file}: ${parserJobErrors.get(status.error_code) || "the parser reported an error"}.`);
			if (status.status !== "queued" && status.status !== "processing") throw new Error(`The document parser stopped reading ${file}`);
			await new Promise((resolve) => setTimeout(resolve, settings.pollMs));
		}
		const result = await fetch(new URL(`v1/uploads/${id}/markdown`, settings.base), { headers, signal: AbortSignal.timeout(60_000) });
		if (!result.ok) throw new Error(`The document parser result was unavailable (HTTP ${result.status})`);
		const markdown = Buffer.from(await result.arrayBuffer());
		if (markdown.length > PARSER_MAX_MARKDOWN_BYTES) throw new Error("The document parser result exceeds 1 MB");
		return { markdown: markdown.toString("utf8"), tokenUsage: status.token_usage ?? null };
	} finally {
		clearInterval(progress);
		await fetch(job, { method: "DELETE", headers, signal: AbortSignal.timeout(10_000) }).catch(() => {});
	}
}

function inlinePlain(line) {
	return line
		.replace(/!\[[^\]]*\]\([^)]*\)/g, "")
		.replace(/\[([^\]]+)\]\((?:[^)\s]+)(?:\s+"[^"]*")?\)/g, "$1")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/?[a-z][^>]*>/gi, "")
		.replace(/\*\*|__|`/g, "")
		.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, "$1");
}

/**
 * Turn the parser's Markdown into plain text for review anchors. Page markers, heading marks, table
 * rules and inline Markdown are removed; each table cell becomes its own line, as in the DOCX the
 * annotator walks. A DOCX with tracked changes ends with "# Edit History" and "# Comments": that
 * part is returned separately as context, so deleted wording can never be used as an anchor.
 */
export function reviewTextFromMarkdown(markdown) {
	let body = String(markdown || "").replace(/\r\n/g, "\n");
	let context = "";
	const history = body.search(/\n# Edit History\n/);
	if (history >= 0 && /\n# Comments\n/.test(body.slice(history))) {
		context = body.slice(history).trim();
		body = body.slice(0, history);
	}
	const lines = [];
	for (const raw of body.split("\n")) {
		const line = raw.trim();
		if (/^\[Page \d+\/\d+\]$/.test(line) || /^<!--.*-->$/.test(line)) continue;
		if (/^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?$/.test(line)) continue;
		if (/^\|.*\|$/.test(line)) {
			for (const cell of line.slice(1, -1).split(/(?<!\\)\|/)) lines.push(inlinePlain(cell.trim()));
			continue;
		}
		lines.push(inlinePlain(line.replace(/^#{1,6}\s+/, "").replace(/^>\s?/, "").replace(/^[-*+]\s+/, "")));
	}
	return { text: lines.join("\n").replace(/\n{3,}/g, "\n\n").trim(), context };
}

/** The first 32 hex characters of a file's SHA-256: names its saved reading, so the same content is read once. */
export function documentFingerprint(bytes) {
	return createHash("sha256").update(bytes).digest("hex").slice(0, 32);
}

// Written beside the target and renamed, so a read that stops halfway never leaves a partial file to reuse.
export async function saveText(destination, text) {
	await mkdir(path.dirname(destination), { recursive: true });
	const partial = `${destination}.${randomUUID()}.partial`;
	await writeFile(partial, text, "utf8");
	await rename(partial, destination);
}

/**
 * The parser's Markdown for one file of this chat (as readChatFile returns it), read once: it's saved in
 * the chat's artifacts folder under the content's fingerprint, and document_read and the reviewer both
 * reuse it from there. A review reads each document in several steps, so without this every step would
 * be a new parser run. Returns { markdown, markdownPath, reused }.
 */
export async function parsedMarkdown(file, settings = parserSettings(), { onProgress = () => {} } = {}) {
	if (!settings) throw new Error("The document parser is not configured");
	const markdownPath = path.join(currentChat().folders.artifacts, "parsed", `${documentFingerprint(file.bytes)}.md`);
	const saved = await readFile(markdownPath, "utf8").catch(() => undefined);
	if (saved !== undefined) return { markdown: saved, markdownPath, reused: true };
	if (file.bytes.length > PARSER_MAX_UPLOAD_BYTES) throw new Error(`${file.name} is larger than the document parser's 25 MB limit.`);
	onProgress(`Reading ${file.name} with the document parser…`);
	const { markdown } = await parserMarkdown(file.name, file.bytes, settings, { onProgress });
	await saveText(markdownPath, markdown);
	return { markdown, markdownPath, reused: false };
}

/**
 * A chat file's text for review: { text, context, method }. With the parser configured, its formats go
 * through the parser (once per file, parsedMarkdown) and become anchor text; Word tracked edits and
 * comments come back separately as context. Text files, and everything when the parser isn't
 * configured, use the local readers, which can't read scanned pages.
 */
export async function extractDocument(filename, { onProgress = () => {} } = {}) {
	const file = await readChatFile(filename);
	const extension = path.extname(file.name).toLowerCase();
	if (TEXT_EXTENSIONS.has(extension)) return { text: file.bytes.toString("utf8"), context: "", method: "text" };
	const settings = parserSettings();
	if (settings && PARSER_FORMATS.has(extension)) {
		const { markdown } = await parsedMarkdown(file, settings, { onProgress });
		return { ...reviewTextFromMarkdown(markdown), method: "document-parser" };
	}
	if (extension === ".docx") return { text: await docxText(file.bytes), context: "", method: "local" };
	if (extension === ".pdf") return { text: await pdfText(file.bytes), context: "", method: "local" };
	if ([".png", ".jpg", ".jpeg"].includes(extension)) return { text: await imageText(filename, file.bytes), context: "", method: "local" };
	if (PARSER_FORMATS.has(extension)) throw new Error(`${file.name} needs the document parser, which is not configured; convert it to PDF or DOCX first.`);
	throw new Error(`Multi-document review cannot extract ${extension || "this file type"}; convert it to PDF, DOCX, Markdown, text, or a supported image first.`);
}

export async function extractDocumentText(filename, options) {
	return (await extractDocument(filename, options)).text;
}

export async function buildReviewPacket(files, primaryFile) {
	const primary = primaryFile ? path.resolve(primaryFile) : path.resolve(files[0]);
	const ordered = [...files].sort((left, right) => Number(path.resolve(right) === primary) - Number(path.resolve(left) === primary));
	const sections = [];
	for (const [index, filename] of ordered.entries()) {
		const absolute = path.resolve(filename);
		const { text: extracted, context } = await extractDocument(absolute);
		const text = extracted.trim();
		if (!text) throw new Error(`${path.basename(absolute)} did not contain extractable text`);
		// Tracked edits and comments inform the review but are never wording a finding can anchor to.
		const trackedChanges = context ? `\n\n## Tracked edits and comments in ${path.basename(absolute)} (context only; not anchorable wording)\n\n${context.replace(/^#/gm, "###")}` : "";
		sections.push(`# Document ${index + 1}: ${path.basename(absolute)}${absolute === primary ? " (PRIMARY AGREEMENT)" : " (RELATED DOCUMENT / ANNEXURE)"}\n\n${text}${trackedChanges}`);
	}
	return sections.join("\n\n---\n\n");
}
