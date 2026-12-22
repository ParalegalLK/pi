import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { inChat, newChat, root } from "./chat.mjs";

const { artifactDownload, localPreview, materializePreviewImages, publishArtifact } = await import("../core/artifacts.mjs");

async function download(url) {
	const target = new URL(url);
	const reply = { writeHead(status, headers) { this.status = status; this.headers = headers; }, end(bytes) { this.bytes = bytes; } };
	await artifactDownload({ url: target.pathname + target.search }, reply);
	return reply;
}

async function publish(chat, name, content) {
	const file = path.join(chat.folders.workspace, name);
	await writeFile(file, content);
	return inChat(chat, () => publishArtifact(file));
}

test("a published file downloads through its signed link, and only exactly as it was signed", async () => {
	const chat = await newChat();
	const item = await publish(chat, "answer note.txt", "A legal work product");
	assert.match(item.download_url, /^http:\/\/127\.0\.0\.1:8160\/artifacts\/[a-f0-9]{64}\/[a-f0-9]{32}\/[a-f0-9]{32}\/artifact-[0-9a-f-]{36}\/answer_note\.txt\?exp=\d+$/);
	const reply = await download(item.download_url);
	assert.equal(reply.status, 200);
	assert.equal(reply.bytes.toString(), "A legal work product");
	assert.match(reply.headers["content-disposition"], /^attachment; filename="answer_note\.txt"$/);

	const other = await newChat("b", "chat-0002");
	const link = new URL(item.download_url);
	for (const [label, change] of [
		["another signature", (url) => { url.pathname = url.pathname.replace(/[a-f0-9]{64}/, "0".repeat(64)); }],
		["another user", (url) => { url.pathname = url.pathname.replace(chat.userHash, other.userHash); }],
		["another chat", (url) => { url.pathname = url.pathname.replace(chat.chatHash, other.chatHash); }],
		["another file name", (url) => { url.pathname = url.pathname.replace("answer_note", "other"); }],
		["a later end", (url) => { url.searchParams.set("exp", String(Number(url.searchParams.get("exp")) + 1)); }],
		["no end", (url) => { url.search = ""; }],
		["a path out of the folder", (url) => { url.pathname = url.pathname.replace("answer_note.txt", "..%2F..%2Fsecret.txt"); }],
	]) {
		const changed = new URL(link);
		change(changed);
		assert.equal((await download(changed)).status, 404, label);
	}
});

test("a link works until its time is over, then says so", async () => {
	const chat = await newChat();
	const item = await publish(chat, "old.txt", "Old");
	const url = new URL(item.download_url);
	const [, , , userHash, chatHash, operation, name] = url.pathname.split("/");
	const past = Math.floor(Date.now() / 1000) - 10;
	// Signed the way older links were, so a change of the form would show here too.
	const signature = createHmac("sha256", process.env.JUNIOR_DE_SARAM_ARTIFACT_SECRET).update(["download", userHash, chatHash, operation, name, past].join("\0")).digest("hex");
	assert.equal((await download(`http://127.0.0.1:8160/artifacts/${signature}/${userHash}/${chatHash}/${operation}/${name}?exp=${past}`)).status, 410);
	const soon = past + 3600;
	const valid = createHmac("sha256", process.env.JUNIOR_DE_SARAM_ARTIFACT_SECRET).update(["download", userHash, chatHash, operation, name, soon].join("\0")).digest("hex");
	assert.equal((await download(`http://127.0.0.1:8160/artifacts/${valid}/${userHash}/${chatHash}/${operation}/${name}?exp=${soon}`)).status, 200);
});

test("a link lifetime with a fraction of an hour still gives a link that works", async () => {
	const before = process.env.DS_LINK_TTL_HOURS;
	process.env.DS_LINK_TTL_HOURS = "0.0084";
	try {
		const chat = await newChat();
		const item = await publish(chat, "short.txt", "Short");
		const expiry = new URL(item.download_url).searchParams.get("exp");
		assert.match(expiry, /^\d+$/, "whole seconds");
		assert.ok(Number(expiry) - Date.now() / 1000 < 40, "about 30 seconds from now");
		assert.equal((await download(item.download_url)).status, 200);
	} finally {
		if (before === undefined) delete process.env.DS_LINK_TTL_HOURS;
		else process.env.DS_LINK_TTL_HOURS = before;
	}
});

test("only this chat's workspace can be published, and only finished formats", async () => {
	const chat = await newChat();
	const other = await newChat("b", "chat-0002");
	const foreign = path.join(other.folders.workspace, "foreign.txt");
	await writeFile(foreign, "private");
	const outside = path.join(root, "outside.txt");
	await writeFile(outside, "private");
	const uploaded = path.join(chat.folders.uploads, "uploaded.txt");
	await writeFile(uploaded, "uploaded");
	for (const file of [foreign, outside, uploaded, path.join(chat.folders.workspace, "missing.txt")]) await assert.rejects(inChat(chat, () => publishArtifact(file)), /^Error: File not found in this chat\.$/, file);
	const script = path.join(chat.folders.workspace, "build.py");
	await writeFile(script, "print(1)");
	await assert.rejects(inChat(chat, () => publishArtifact(script)), /Unsupported deliverable format/);
	await assert.rejects(publishArtifact(script), /can only run for a chat/, "no chat, no file");
});

test("each picture of a preview becomes its own file with its own link", async () => {
	const chat = await newChat();
	const data = Buffer.from("preview page").toString("base64");
	const operation = "preview-11111111-2222-4333-8444-555555555555";
	const html = await inChat(chat, () => materializePreviewImages(`<main><img alt="one" src="data:image/png;base64,${data}"><img alt="two" src="data:image/png;base64,${data}"></main>`, operation));
	assert.doesNotMatch(html, /data:image\/png/);
	const links = [...html.matchAll(/<figure><img alt="Document page (\d)" src="([^"]+)"><\/figure>/g)];
	assert.deepEqual(links.map((link) => link[1]), ["1", "2"]);
	for (const [index, [, , url]] of links.entries()) {
		assert.ok(url.includes(`/${operation}/preview-${index + 1}.png?exp=`));
		const reply = await download(url);
		assert.equal(reply.bytes.toString(), "preview page");
		assert.match(reply.headers["content-disposition"], /^inline/);
	}
});

test("a text file gets a preview, and publishing the same file again reuses it", async () => {
	const chat = await newChat();
	const item = await publish(chat, "memo.md", "# Memo\n\nShort.\n");
	assert.match(item.artifact_markup, /^:::artifact\{identifier="de-saram-[a-f0-9]{20}" type="text\/html" title="memo\.md — Preview"\}/);
	await mkdir(path.join(chat.folders.workspace, "x"), { recursive: true });
	const again = await inChat(chat, async () => {
		const first = await publishArtifact(path.join(chat.folders.workspace, "memo.md"));
		return [first, await localPreview(first.file_path)];
	});
	assert.equal(again[0].preview_key, again[1].preview_key);
	assert.equal(await readFile(again[0].file_path, "utf8"), "# Memo\n\nShort.\n");
});
