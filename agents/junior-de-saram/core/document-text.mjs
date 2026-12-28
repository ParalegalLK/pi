import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readChatFile } from "../../../bridge/core/chat-scope.mjs";
import { parsedMarkdown, parserSettings, reviewTextFromMarkdown } from "../../../bridge/core/document-text.mjs";

// Review documents are read by De Saram's Document Parser (file-in, Markdown-out
// upload API): it OCRs scans and images, converts legacy Sinhala/Tamil fonts and
// reports DOCX tracked edits and comments. The parser client and the reading saved
// per file are the shared ones (bridge/core/document-text.mjs), so a review and
// document_read share one parser run. Their settings keep his DESARAM_PARSER_* names
// (settingNames in his profile). Without a configured parser (native development
// only), DOCX, PDF and images fall back to local extraction.
const PARSER_FORMATS = new Set([".pdf", ".docx", ".doc", ".odt", ".xls", ".xlsx", ".pptx", ".png", ".jpg", ".jpeg"]);
const TEXT_FORMATS = new Set([".txt", ".md", ".json"]);
const extractor = fileURLToPath(new URL("../review/extract_text.py", import.meta.url));

export const reviewFormats = new Set([...PARSER_FORMATS, ...TEXT_FORMATS]);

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
 * The parser reads each file of a chat once (parsedMarkdown), for document_read too.
 */
export async function extractDocument(filename, { onProgress = () => {} } = {}) {
	const file = await readChatFile(filename);
	const extension = path.extname(file.name).toLowerCase();
	if (TEXT_FORMATS.has(extension)) return { text: file.bytes.toString("utf8"), context: "", method: "text" };
	if (!PARSER_FORMATS.has(extension)) throw new Error(`Document review cannot read ${extension || "this file type"}; supply PDF, Word, OpenDocument, Excel, PowerPoint, an image, or text.`);
	const settings = parserSettings();
	if (settings) return { ...reviewTextFromMarkdown((await parsedMarkdown(file, settings, { onProgress })).markdown), method: "document-parser" };
	return { text: await localText(file.name, extension, file.bytes), context: "", method: "local" };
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
