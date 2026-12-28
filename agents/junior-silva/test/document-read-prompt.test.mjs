import assert from "node:assert/strict";
import { test } from "node:test";
import juniorSilvaLegalContext from "../extensions/junior-silva-legal-context.ts";
import { mcpTools } from "../../../bridge/mcp/server.mjs";

// Builds the system prompt the way Pi does: every before_agent_start handler extends it in turn.
function systemPrompt() {
	const handlers = [];
	juniorSilvaLegalContext({ on: (event, handler) => event === "before_agent_start" && handlers.push(handler), sendMessage: () => {} });
	return handlers.reduce((prompt, handler) => handler({ systemPrompt: prompt }).systemPrompt, "BASE PROMPT");
}

test("the system prompt tells Pi to read uploaded documents with document_read first, then the saved text", () => {
	const prompt = systemPrompt();
	const section = prompt.slice(prompt.indexOf("## Reading uploaded documents"));
	assert.ok(prompt.includes("## Reading uploaded documents"), "the section is there");
	assert.match(section, /PDF, Word \(DOCX, DOC\), OpenDocument \(ODT\), Excel \(XLS, XLSX\) or PowerPoint \(PPTX\) file, or an image of a document \(PNG, JPG\), call document_read with its path first/);
	assert.match(section, /Do not extract its text yourself in the sandbox/);
	assert.match(section, /read markdown_path with the read tool, in parts for a long document/);
});

test("translation, reviews, photos and editing Office files are the exceptions", () => {
	const section = systemPrompt().split("## Reading uploaded documents")[1];
	assert.match(section, /To translate a document, give the original file to the translator tools; do not call document_read first/);
	assert.match(section, /For a document review, follow the sri-lankan-legal-review skill/);
	assert.match(section, /For a photo or image whose visual content matters/);
	assert.match(section, /To edit, fill or convert an Office file/);
});

test("document_read's own description gives the same translation and review exception", () => {
	const tool = mcpTools.find((item) => item.name === "document_read");
	assert.match(tool.description, /Not needed to translate a document or to start a review/);
});
