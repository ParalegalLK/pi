import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readChatFile } from "../../../bridge/core/chat-scope.mjs";

// Review documents are read by De Saram's Document Parser (file-in, Markdown-out
// upload API): it OCRs scans and images, converts legacy Sinhala/Tamil fonts and
// reports DOCX tracked edits and comments. Without a configured parser (native
// development only), DOCX, PDF and images fall back to local extraction.
const PARSER_FORMATS = new Set([".pdf", ".docx", ".doc", ".odt", ".xls", ".xlsx", ".pptx", ".png", ".jpg", ".jpeg"]);
const TEXT_FORMATS = new Set([".txt", ".md", ".json"]);
const MAX_MARKDOWN_BYTES = 1024 * 1024;
const extractor = fileURLToPath(new URL("../review/extract_text.py", import.meta.url));

export const reviewFormats = new Set([...PARSER_FORMATS, ...TEXT_FORMATS]);

function parserSettings() {
	const url = process.env.DESARAM_PARSER_URL?.trim();
	const key = process.env.DESARAM_PARSER_KEY?.trim();
	if (!url || !key) return undefined;
	const base = new URL(url.endsWith("/") ? url : `${url}/`);
	if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error("DESARAM_PARSER_URL must be a plain HTTP(S) URL");
	return { base, key, timeoutMs: Number(process.env.DESARAM_PARSER_TIMEOUT_MS || 1_200_000), pollMs: Number(process.env.DESARAM_PARSER_POLL_MS || 2_000) };
}

const parserErrors = new Map([
	["extraction_failed", "the parser could not extract complete text (for a scan, some pages may be unreadable)"],
	["preparation_timeout", "the parser timed out"],
]);

/** Send one document to the parser upload API and return its Markdown. The job is always deleted. */
export async function parserMarkdown(name, bytes, settings = parserSettings(), { onProgress = () => {} } = {}) {
	if (!settings) throw new Error("The document parser is not configured");
	const extension = path.extname(name).toLowerCase();
	const headers = { Authorization: `Bearer ${settings.key}` };
	const form = new FormData();
	// The parser chooses its reader from the extension; the client's filename is not sent.
	form.set("file", new Blob([bytes]), `document${extension}`);
	form.set("anonymizer", "false");
	form.set("add_sep_markers", "false");
	form.set("require_complete", "true");
	const submitted = await fetch(new URL("v1/uploads", settings.base), { method: "POST", headers, body: form, signal: AbortSignal.timeout(120_000) });
	if (submitted.status !== 202) {
		const detail = (await submitted.json().catch(() => ({})))?.detail;
		throw new Error(`The document parser refused ${path.basename(name)} (HTTP ${submitted.status}${typeof detail === "string" ? `: ${detail.slice(0, 200)}` : ""})`);
	}
	const { id } = await submitted.json();
	if (!/^[a-f0-9]{32}$/.test(String(id))) throw new Error("The document parser returned an invalid job ID");
	const job = new URL(`v1/uploads/${id}`, settings.base);
	try {
		const deadline = Date.now() + settings.timeoutMs;
		let announced = Date.now();
		while (true) {
			const response = await fetch(job, { headers, signal: AbortSignal.timeout(30_000) });
			if (!response.ok) throw new Error(`The document parser status check failed (HTTP ${response.status})`);
			const status = await response.json();
			if (status.status === "ready") break;
			if (status.status === "error") throw new Error(`Could not read ${path.basename(name)}: ${parserErrors.get(status.error_code) || "the parser reported an error"}.`);
			if (status.status !== "queued" && status.status !== "processing") throw new Error(`The document parser stopped reading ${path.basename(name)}`);
			if (Date.now() > deadline) throw new Error(`The document parser did not finish ${path.basename(name)} in time`);
			if (Date.now() - announced >= 20_000) { announced = Date.now(); onProgress(`Still reading ${path.basename(name)}…`); }
			await new Promise((resolve) => setTimeout(resolve, settings.pollMs));
		}
		const result = await fetch(new URL(`v1/uploads/${id}/markdown`, settings.base), { headers, signal: AbortSignal.timeout(60_000) });
		if (!result.ok) throw new Error(`The document parser result was unavailable (HTTP ${result.status})`);
		const markdown = Buffer.from(await result.arrayBuffer());
		if (markdown.length > MAX_MARKDOWN_BYTES) throw new Error("The document parser result exceeds 1 MB");
		return markdown.toString("utf8");
	} finally {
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
 * Turn parser Markdown into the plain review text that anchors are checked against.
 * Page markers, heading marks, table rules and inline Markdown are removed; each
 * table cell becomes its own line, as in the DOCX the annotator walks. A DOCX with
 * tracked changes ends with "# Edit History" and "# Comments": that is returned as
 * context, so deleted wording can never be accepted as an anchor.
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

// Every local reader takes bytes on stdin, so no helper opens a path Pi could swap.
function run(command, args, input) {
	return new Promise((resolve, reject) => {
		const child = execFile(command, args, { windowsHide: true, maxBuffer: 24 * 1024 * 1024, timeout: 180_000 }, (error, stdout, stderr) => {
			if (error) return reject(new Error(String(stderr || error.message).trim().slice(-1200)));
			resolve(String(stdout || ""));
		});
		child.stdin.on("error", () => {});
		child.stdin.end(input);
	});
}

async function localText(name, extension, bytes) {
	if (extension === ".docx") return run("python3", [extractor, "docx"], bytes);
	if (extension === ".pdf") return run("python3", [extractor, "pdf"], bytes);
	if ([".png", ".jpg", ".jpeg"].includes(extension)) return run("tesseract", ["stdin", "stdout", "-l", "eng"], bytes);
	throw new Error(`${name} needs the document parser, which is not configured`);
}

/**
 * Read a document in the current chat's folders.
 * Returns { text, context, method }: text is anchorable plain text; context holds
 * tracked edits and comments; method is "document-parser", "local" or "text".
 */
export async function extractDocument(filename, { onProgress = () => {} } = {}) {
	const { bytes, name } = await readChatFile(filename);
	const extension = path.extname(name).toLowerCase();
	if (TEXT_FORMATS.has(extension)) return { text: bytes.toString("utf8"), context: "", method: "text" };
	if (!PARSER_FORMATS.has(extension)) throw new Error(`Document review cannot read ${extension || "this file type"}; supply PDF, Word, OpenDocument, Excel, PowerPoint, an image, or text.`);
	const settings = parserSettings();
	if (settings) return { ...reviewTextFromMarkdown(await parserMarkdown(name, bytes, settings, { onProgress })), method: "document-parser" };
	return { text: await localText(name, extension, bytes), context: "", method: "local" };
}

/** One Markdown packet of every supplied document, review targets first. */
export function buildReviewPacket(documents) {
	const ordered = [...documents].sort((left, right) => Number(right.role === "review_target") - Number(left.role === "review_target"));
	return ordered.map((document, index) => [
		`# Document ${index + 1}: ${document.filename} (${document.role === "review_target" ? "REVIEW TARGET" : "SUPPORTING DOCUMENT"})`,
		"",
		document.text,
		...(document.context ? ["", `## Tracked edits and comments in ${document.filename} (context only; not anchorable wording)`, "", document.context.replace(/^#/gm, "###")] : []),
	].join("\n")).join("\n\n---\n\n");
}
