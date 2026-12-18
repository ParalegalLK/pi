import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { inChat, newChat } from "./chat.mjs";

const { dispatchMcpRequest } = await import("../../../bridge/mcp/server.mjs");
const { handlers, tools } = await import("../tools/index.mjs");
const call = (name, args) => dispatchMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

test("the tools the AI sees, in their order. The code runner (OD4) and template copy (OD5) aren't among them", () => {
	assert.deepEqual(tools.map((tool) => tool.name), [
		"legal_source_retrieve_details", "workbench_publish_artifact", "firm_research", "de_saram_precedent_search", "de_saram_precedent_read", "de_saram_validate_draft",
		"public_web_search", "deep_public_web_research", "web_page_read", "document_read", "review_prepare_document_set", "review_record_checkpoint_outcome", "review_finalize_document", "prepare_document_preview",
	]);
	assert.deepEqual([...handlers.keys()].sort(), tools.map((tool) => tool.name).sort());
});

test("results keep his own form: plain text for the AI, and the file only in the structured data", async () => {
	const chat = await newChat();
	const file = path.join(chat.folders.workspace, "memo.md");
	await writeFile(file, "# Memo\n\nDate: [DATE]\n");
	const { result: checked } = await inChat(chat, () => call("de_saram_validate_draft", { file_path: file }));
	assert.equal(checked.structuredContent, undefined);
	assert.deepEqual(JSON.parse(checked.content[0].text).placeholders, ["[DATE]"]);
	assert.doesNotMatch(checked.content[0].text, /\n/, "on one line, as before");

	const { result: published } = await inChat(chat, () => call("workbench_publish_artifact", { file_path: file }));
	assert.deepEqual(JSON.parse(published.content[0].text), { status: "completed", filename: "memo.md", download_url: published.structuredContent.download_url, preview_ready: true });
	assert.equal(published.structuredContent.artifact.download_url, published.structuredContent.download_url);
	assert.match(published.structuredContent.artifact_markup, /^:::artifact\{/);
	assert.doesNotMatch(published.content[0].text, /:::artifact|file_path/, "the AI gets neither the preview nor a local path");

	const { result: failed } = await inChat(chat, () => call("de_saram_validate_draft", { file_path: "/etc/passwd.txt" }));
	assert.deepEqual(failed, { content: [{ type: "text", text: "File not found in this chat." }], isError: true });
	assert.equal((await call("de_saram_validate_draft", { file_path: file })).result.isError, true, "without a chat");
});

test("nothing the AI reads tells it to use a tool that isn't there", async () => {
	const folder = new URL("../", import.meta.url);
	const texts = [JSON.stringify(tools), ...await Promise.all(["extensions/junior-de-saram-context.ts", "core/precedents.mjs", "core/drafting-catalog.mjs"].map((file) => readFile(new URL(file, folder), "utf8")))];
	for (const file of await readdir(new URL("skills/", folder), { recursive: true })) if (file.endsWith(".md")) texts.push(await readFile(new URL(`skills/${file}`, folder), "utf8"));
	const offered = new Set(tools.map((tool) => tool.name));
	const named = new Set(texts.flatMap((text) => text.match(/\b(?:de_saram|review|firm|public|deep|legal|workbench|code_runner|prepare)_[a-z_]+\b/g) ?? []));
	assert.deepEqual([...named].filter((name) => /^(?:de_saram_|code_runner)/.test(name) && !offered.has(name)), []);
	assert.ok(named.has("de_saram_precedent_search") && named.has("firm_research"), "the names are found at all");
});
