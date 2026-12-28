// What bridge/test/chat-file-guard.test.mjs checks for Junior Silva's tools, for his: no tool gives one user's chat a
// file of another's. The attacks go through the tool server, as Pi's calls do.
import assert from "node:assert/strict";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { inChat, newChat } from "./chat.mjs";

const { dispatchMcpRequest } = await import("../../../bridge/mcp/server.mjs");
const { tools } = await import("../tools/index.mjs");
const NOT_FOUND = "File not found in this chat.";
const SECRET = "CLIENT-A-SECRET the agreement reference number is 4711";
const a = await newChat("a", "chat-of-user-a");
const b = await newChat("b", "chat-of-user-b");

const upload = path.join(a.folders.uploads, "contract.md");
const work = path.join(a.folders.workspace, "draft.md");
const review = path.join(a.folders.artifacts, "review-preparation-1");
const reviewText = path.join(review, "review-target-1-source.txt");
const reviewContext = path.join(review, "review-context.json");
await mkdir(review, { recursive: true });
for (const file of [upload, work, reviewText]) await writeFile(file, SECRET);
const target = { id: "review-target-1", filename: "contract.md", file: upload, source_text_file: reviewText, clauses: [] };
await writeFile(reviewContext, JSON.stringify({ checkpoint: { required: false, status: "not_required" }, targets: [target], documents: [], secret: SECRET }));

const categories = [{ name: "One", color: "red" }, { name: "Two", color: "orange" }, { name: "Three", color: "yellow" }];
const findings = [{ clause_number: "1", anchor_text: "the agreement reference number is 4711", classification: "One", severity: "high", title: "T", explanation: "E", recommendation: "R" }];
const finish = (file) => ["review_finalize_document", { review_context_file: file, categories, perspective: "Tenant", findings }];

async function refused(chat, name, args) {
	const { result } = await inChat(chat, () => dispatchMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }));
	assert.equal(result.isError, true, `${name} ${JSON.stringify(args)}`);
	assert.equal(result.content[0].text, NOT_FOUND, name);
}
// Every tool that takes a file of the chat, with a path put in each place one can go.
const attacks = (file) => [
	["workbench_publish_artifact", { file_path: file }],
	["prepare_document_preview", { file_path: file }],
	["de_saram_validate_draft", { file_path: file }],
	["document_read", { file_path: file }],
	["review_prepare_document_set", { file_paths: [file] }],
	["review_prepare_document_set", { file_paths: [path.join(b.folders.uploads, "own.txt"), file] }],
	["review_prepare_document_set", { file_paths: [path.join(b.folders.uploads, "own.txt")], supporting_file_paths: [file] }],
	["review_record_checkpoint_outcome", { review_context_file: file, outcome: "skip" }],
	finish(file),
];
await writeFile(path.join(b.folders.uploads, "own.txt"), "1. Own\nOwn text.\n");

test("the attacks below cover every tool that takes a file", () => {
	const takesFile = tools.filter((tool) => Object.keys(tool.inputSchema.properties).some((name) => /file/.test(name))).map((tool) => tool.name);
	assert.deepEqual([...new Set(attacks("x").map(([name]) => name))].sort(), takesFile.sort());
});

test("no tool gives user B a file of user A's chat, by its path, with .., or through a shortcut", async (t) => {
	t.mock.method(console, "warn", () => {});
	const before = await readFile(reviewContext, "utf8");
	const shortcut = path.join(b.folders.workspace, "shortcut.md");
	await symlink(upload, shortcut);
	const climbing = path.join(b.folders.workspace, "..", "..", "..", "..", a.userHash, "chats", a.chatHash, "uploads", "contract.md");
	for (const file of [upload, work, reviewText, reviewContext, shortcut, climbing, "/etc/hostname", path.join(b.folders.sessions, "x.md")]) {
		for (const [name, args] of attacks(file)) {
			// A draft check and a preview look at the file type first, which tells nothing about the file.
			if (name === "de_saram_validate_draft" && !/\.(md|txt)$/.test(file)) continue;
			await refused(b, name, args);
		}
	}
	assert.equal(await readFile(reviewContext, "utf8"), before, "and nothing of user A's changed");
});

test("the same calls work for user A, so the refusals above are about the chat", async () => {
	const call = (name, args) => inChat(a, () => dispatchMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }));
	assert.equal((await call("de_saram_validate_draft", { file_path: work })).result.isError, undefined);
	assert.equal((await call("workbench_publish_artifact", { file_path: work })).result.isError, undefined);
	const { result } = await call("review_prepare_document_set", { file_paths: [upload], user_context: "Protect the tenant." });
	assert.equal(result.isError, undefined, result.content[0].text);
	// document_read finds user A's file, and refuses it only for being text already.
	const read = (await call("document_read", { file_path: upload })).result;
	assert.equal(read.isError, true);
	assert.match(read.content[0].text, /contract\.md is already text/);
});

test("a forged review file can't bring in another chat's document, and Pi can't hand in one of its own", async (t) => {
	t.mock.method(console, "warn", () => {});
	const own = path.join(b.folders.workspace, "own-source.txt");
	await writeFile(own, SECRET);
	const forge = async (folder, name, changes) => {
		const file = path.join(folder, name);
		await writeFile(file, JSON.stringify({ checkpoint: { required: false, status: "not_required" }, documents: [], targets: [{ ...target, file: own, source_text_file: own, ...changes }] }));
		return file;
	};
	await refused(b, ...finish(await forge(b.folders.artifacts, "text.json", { source_text_file: reviewText })));
	await refused(b, ...finish(await forge(b.folders.artifacts, "file.json", { file: upload })));
	await refused(b, ...finish(await forge(b.folders.workspace, "in-workspace.json", {})));
});
