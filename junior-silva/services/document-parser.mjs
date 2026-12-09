import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { currentChat, readChatFile } from "../core/chat-scope.mjs";
import { extractDocumentText, PARSER_FORMATS, parserMarkdown, parserSettings } from "../core/document-text.mjs";

// document_read: Pi reads an uploaded document, a scan included, without spending its own model
// tokens on the file. The document parser turns it into Markdown; the full Markdown is saved in the
// chat's artifacts folder (read-only in Pi's sandbox, at the same path), and Pi gets that path plus a
// preview of the first 1,800 characters, then reads the full file itself. This follows Elijah's
// review tool in the De Saram Pi, which saves the full text as document_packet and returns a
// 1,800-character excerpt per document.
const PREVIEW_CHARACTERS = 1800;
// The parser refuses larger uploads itself (MAX_SOURCE_BYTES in its api/uploads.py).
const PARSER_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const TEXT_FORMATS = new Set([".txt", ".md", ".json", ".csv"]);
// What the local readers in core/document-text.mjs can read without the parser.
const LOCAL_FORMATS = new Set([".pdf", ".docx", ".png", ".jpg", ".jpeg"]);

function pageCount(markdown) {
	const totals = [...markdown.matchAll(/^\[Page \d+\/(\d+)\]$/gm)].map((match) => Number(match[1]));
	return totals.length ? Math.max(...totals) : null;
}

// Written beside the target and renamed, so a read that stops halfway never leaves a partial file to reuse.
async function saveText(destination, text) {
	await mkdir(path.dirname(destination), { recursive: true });
	const partial = `${destination}.${randomUUID()}.partial`;
	await writeFile(partial, text, "utf8");
	await rename(partial, destination);
}

export async function readDocument(args, { onProgress = () => {} } = {}) {
	const requested = String(args?.file_path || "").trim();
	if (!requested) throw new Error("Give file_path: the uploaded document to read.");
	const started = Date.now();
	const file = await readChatFile(requested);
	const extension = path.extname(file.name).toLowerCase();
	if (TEXT_FORMATS.has(extension)) throw new Error(`${file.name} is already text: read it directly with the read tool.`);
	if (!PARSER_FORMATS.has(extension)) throw new Error(`document_read can't read ${extension || "this file type"}. It reads PDF, Word (DOCX, DOC), OpenDocument (ODT), Excel (XLS, XLSX), PowerPoint (PPTX) and images (PNG, JPG).`);
	// The same file in this chat is read once: the saved Markdown is named after its content.
	const fingerprint = createHash("sha256").update(file.bytes).digest("hex").slice(0, 32);
	const folder = path.join(currentChat().folders.artifacts, "parsed");
	const settings = parserSettings();
	let markdown;
	let markdownPath;
	let reused = false;
	if (settings) {
		markdownPath = path.join(folder, `${fingerprint}.md`);
		markdown = await readFile(markdownPath, "utf8").catch(() => undefined);
		reused = markdown !== undefined;
		if (!reused) {
			if (file.bytes.length > PARSER_MAX_UPLOAD_BYTES) throw new Error(`${file.name} is larger than the document parser's 25 MB limit.`);
			onProgress(`Reading ${file.name} with the document parser…`);
			({ markdown } = await parserMarkdown(file.name, file.bytes, settings, { onProgress }));
			await saveText(markdownPath, markdown);
		}
	} else {
		// No parser (for example a developer's machine): the local readers, which can't read scanned
		// pages. Not reused, so the parser's reading replaces it once the parser is configured.
		if (!LOCAL_FORMATS.has(extension)) throw new Error(`${file.name} needs the document parser, which is not configured.`);
		markdownPath = path.join(folder, `${fingerprint}.local.md`);
		markdown = await extractDocumentText(file.absolute);
		await saveText(markdownPath, markdown);
	}
	const readBy = settings ? "document-parser" : "local";
	const complete = markdown.length <= PREVIEW_CHARACTERS;
	const pages = pageCount(markdown);
	// Sizes and timing only: never the document's text or its name.
	console.log(`[junior-silva-v2] document_read: ${readBy}${reused ? " (reused)" : ""}, ${markdown.length} characters, ${pages ?? "?"} pages, ${Date.now() - started} ms`);
	return {
		file: file.name,
		read_by: readBy,
		reused,
		pages,
		words: markdown.split(/\s+/).filter(Boolean).length,
		characters: markdown.length,
		markdown_path: markdownPath,
		preview: markdown.slice(0, PREVIEW_CHARACTERS),
		preview_is_complete: complete,
		instruction: [
			complete ? "The preview is the whole document." : `The preview is only the first ${PREVIEW_CHARACTERS} characters. Read the full text from markdown_path with the read tool before answering about this document; for a long document, read it in parts (offset and limit).`,
			settings ? "" : "The document parser isn't configured, so this was read locally: text on scanned pages may be missing.",
		].filter(Boolean).join(" "),
	};
}
