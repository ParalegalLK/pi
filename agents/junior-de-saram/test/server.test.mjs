// His chat endpoint as LibreChat sees it, with a stand-in for the runner and Pi. Each test queues what Pi answers.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { inChat, newChat, root } from "./chat.mjs";

const { publishArtifact } = await import("../core/artifacts.mjs");
const API_KEY = "test-api-key-0123456789";
const RUNNER_SECRET = "test-runner-secret-0123456789abcdef0123";
const runs = [];
const stops = [];
const queue = [];

// A run stays open until its handler ends it. Stop ends it too, as the real runner does.
const runner = createServer(async (req, res) => {
	assert.equal(req.headers.authorization, `Bearer ${RUNNER_SECRET}`);
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	const stopping = /^\/runs\/([^/]+)\/stop$/.exec(req.url);
	if (stopping) {
		stops.push(stopping[1]);
		res.writeHead(202).end();
		return runs.find((run) => run.body.requestId === stopping[1])?.end(137);
	}
	const run = { body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
	res.writeHead(200, { trailer: "x-run-exit, x-run-reason" });
	run.say = (event) => res.write(`${JSON.stringify(event)}\n`);
	run.end = (code = 0) => { if (!res.writableEnded) { res.addTrailers({ "x-run-exit": String(code), "x-run-reason": "done" }); res.end(); } };
	run.answer = (text) => { run.say(says(text)); run.end(); };
	runs.push(run);
	(queue.shift() ?? ((next) => next.answer("ok")))(run);
});
await new Promise((resolve) => runner.listen(0, "127.0.0.1", resolve));
after(() => { runner.closeAllConnections(); runner.close(); });

const says = (text) => ({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], usage: { input: 10, output: 5 } } });
const thinks = (delta, contentIndex = 0) => ({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex, delta } });

async function startServer(settings = {}) {
	const port = 20000 + Math.floor(Math.random() * 12000);
	const child = spawn(process.execPath, [fileURLToPath(new URL("../server/openai.mjs", import.meta.url))], {
		env: { ...process.env, JUNIOR_DE_SARAM_PORT: String(port), JUNIOR_DE_SARAM_API_KEY: API_KEY, JUNIOR_DE_SARAM_ARTIFACT_SECRET: process.env.JUNIOR_DE_SARAM_ARTIFACT_SECRET, DS_RUNNER_URL: `http://127.0.0.1:${runner.address().port}`, DS_RUNNER_SECRET: RUNNER_SECRET, PI_PROVIDER: "google", PI_MODEL: "gemini-3.8-flash", DS_ALLOWED_MODELS: "google/gemini-3.8-flash,openai/gpt-6.1-sol", GEMINI_API_KEY: "test", OPENAI_API_KEY: "test", ...settings },
		stdio: ["ignore", "pipe", "pipe"],
	});
	const server = { url: `http://127.0.0.1:${port}`, log: "" };
	after(() => child.kill("SIGKILL"));
	for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { server.log += chunk; });
	const deadline = Date.now() + 15_000;
	while (!server.log.includes("listening on")) {
		assert.ok(child.exitCode === null && Date.now() < deadline, `The server did not start: ${server.log}`);
		await delay(50);
	}
	return server;
}
const server = await startServer();

function ask(text, { chat = "server-chat-1", user = "a".repeat(24), stream = false, headers = {}, body = {}, signal, to = server } = {}) {
	return fetch(`${to.url}/v1/chat/completions`, { method: "POST", signal, headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json", "x-librechat-user-id": user, "x-librechat-conversation-id": chat, ...headers }, body: JSON.stringify({ stream, messages: [{ role: "user", content: text }], ...body }) });
}
// The usage records in the spool, as the server writes them after each message (usage-ledger.mjs).
async function usageRecords() {
	const spool = path.join(root, "usage-spool");
	const records = [];
	for (const name of await readdir(spool).catch(() => [])) records.push(...(await readFile(path.join(spool, name), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line)));
	return records;
}
async function usageRecordsOf(chat, count) {
	for (let tries = 0; tries < 40; tries += 1) {
		const found = (await usageRecords()).filter((record) => record.conversation_id === chat);
		if (found.length >= count) return found;
		await delay(50);
	}
	return (await usageRecords()).filter((record) => record.conversation_id === chat);
}
async function readStream(response) {
	const result = { answer: "", thoughts: "", done: false };
	for (const line of (await response.text()).split("\n")) {
		if (line === "data: [DONE]") result.done = true;
		if (!line.startsWith("data: {")) continue;
		const event = JSON.parse(line.slice(6));
		if (event.usage) result.usage = event.usage;
		result.answer += event.choices[0]?.delta.content ?? "";
		result.thoughts += event.choices[0]?.delta.reasoning_content ?? "";
	}
	return result;
}

test("a question: the thinking as it comes, then the answer and its tokens", async () => {
	queue.push((run) => { run.say(thinks("First, ")); run.say(thinks("the Rent Act.")); run.answer("A lease is a contract."); });
	const result = await readStream(await ask("What is a lease?", { stream: true, body: { stream_options: { include_usage: true } } }));
	assert.deepEqual(result, { answer: "A lease is a contract.", thoughts: "First, the Rent Act.", done: true, usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } } });
	const { body } = runs.at(-1);
	assert.match(body.prompt, /User request:\nWhat is a lease\?$/);
	assert.match(body.runToken, /^[a-f0-9]{64}$/);
	assert.deepEqual([body.slot, body.provider, body.model, body.thinking], [1, "google", "gemini-3.8-flash", "medium"]);

	queue.push((run) => run.answer("The same, in one piece."));
	const whole = await (await ask("What is a lease?")).json();
	assert.equal(whole.object, "chat.completion");
	assert.equal(whole.model, "junior-de-saram-pi");
	assert.equal(whole.choices[0].message.content, "The same, in one piece.");
});

test("after 15 s of quiet, the Thoughts box gets an invisible character, so LibreChat's page stays live", async () => {
	// One run is quiet for 24 s, as in a long tool call. The other thinks every 4 s, so it needs no help.
	const handler = async (run) => {
		const quiet = run.body.prompt.includes("Quiet");
		run.say(thinks("Thinking."));
		for (let step = 0; step < 6; step += 1) {
			await delay(4_000);
			if (!quiet) run.say(thinks("."));
		}
		run.answer("Done.");
	};
	queue.push(handler, handler);
	const [quiet, thinking] = await Promise.all(["Quiet please", "Think please"].map((text, n) => ask(text, { chat: `server-chat-quiet-${n}`, stream: true }).then(readStream)));
	assert.ok(quiet.thoughts.includes("\u200b"), "the quiet run got the invisible character");
	assert.equal(quiet.thoughts.replaceAll("\u200b", ""), "Thinking.");
	assert.equal(thinking.thoughts, "Thinking.......");
	assert.equal(quiet.answer, "Done.");
});

test("each message leaves one usage record in the spool, a failed one too", async () => {
	const call = (usage) => ({ type: "message_end", message: { role: "assistant", provider: "google", model: "gemini-3.8-flash", content: [{ type: "toolCall", id: "1", name: "x", arguments: {} }], usage } });
	queue.push((run) => { run.say(call({ input: 100, output: 20, cacheRead: 50, reasoning: 7, cost: { total: 0.002 } })); run.say(call({ input: 30, output: 10, cost: { total: 0.001 } })); run.answer("Recorded."); });
	const response = await (await ask("Count me", { chat: "server-chat-usage-1", headers: { "x-librechat-message-id": "message-0001" } })).json();
	// LibreChat's meter: the two calls and the answer's own 10 and 5, cached input included.
	assert.deepEqual(response.usage, { prompt_tokens: 190, completion_tokens: 35, total_tokens: 225, prompt_tokens_details: { cached_tokens: 50 }, completion_tokens_details: { reasoning_tokens: 7 } });
	const [record] = await usageRecordsOf("server-chat-usage-1", 1);
	assert.equal(record.request_id, response.id);
	assert.deepEqual([record.product, record.service, record.caller, record.user_id, record.message_id, record.status], ["junior-de-saram", "pi", "librechat", "a".repeat(24), "message-0001", "success"]);
	const gemini = record.models.find((model) => model.model === "gemini-3.8-flash");
	assert.deepEqual([gemini.provider, gemini.calls, gemini.input, gemini.cached_input, gemini.output, gemini.thinking, gemini.cost_estimate_usd], ["google", 2, 130, 50, 30, 7, 0.003]);
	assert.deepEqual(record.totals, { calls: 3, input: 140, cached_input: 50, cache_write: 0, output: 35, thinking: 7 });
	assert.ok(!JSON.stringify(record).includes("Count me") && !JSON.stringify(record).includes("Recorded."), "no chat text");

	queue.push((run) => { run.say(call({ input: 40, output: 4 })); run.end(1); });
	assert.equal((await ask("Fail me", { chat: "server-chat-usage-2" })).status, 500);
	const [failed] = await usageRecordsOf("server-chat-usage-2", 1);
	assert.deepEqual([failed.status, failed.error_type, failed.totals.input], ["failed", "Error", 40]);
	assert.equal((await usageRecordsOf("server-chat-usage-1", 2)).length, 1, "one record per message");
});

test("the model and effort the user picked reach Pi, and others are refused", async () => {
	queue.push((run) => run.answer("ok"));
	assert.equal((await ask("x", { headers: { "x-pi-model": "openai/gpt-6.1-sol", "x-pi-thinking": "max" } })).status, 200);
	assert.deepEqual([runs.at(-1).body.provider, runs.at(-1).body.model, runs.at(-1).body.thinking], ["openai", "gpt-6.1-sol", "max"]);
	const before = runs.length;
	for (const headers of [{ "x-pi-model": "anthropic/claude-opus-5-5" }, { "x-pi-thinking": "ultra" }]) assert.equal((await ask("x", { headers })).status, 400);
	assert.equal(runs.length, before);
	const { models } = await (await fetch(`${server.url}/v1/pi/models`, { headers: { authorization: `Bearer ${API_KEY}` } })).json();
	assert.deepEqual(models.map((model) => model.id), ["gemini-3.8-flash", "gpt-6.1-sol"]);
});

test("an attached file is saved in the chat and named to Pi, only in the message that brought it", async () => {
	const body = { messages: [{ role: "user", content: [{ type: "text", text: "Review this." }, { type: "file", file: { filename: "lease.pdf", file_data: `data:application/pdf;base64,${Buffer.from("%PDF-made-up").toString("base64")}` } }] }] };
	await ask("", { chat: "server-chat-2", body });
	const [, file] = /- (\/\S+\.pdf)/.exec(runs.at(-1).body.prompt);
	const chat = await newChat("a", "server-chat-2");
	assert.equal(path.dirname(file), chat.folders.uploads);
	assert.equal(await readFile(file, "utf8"), "%PDF-made-up");
	await ask("And now?", { chat: "server-chat-2" });
	assert.match(runs.at(-1).body.prompt, /Documents supplied in earlier turns remain available/);
	assert.equal(runs.at(-1).body.chatHash, runs.at(-2).body.chatHash);
});

test("a published file: its link works, and the answer gets the preview once", async () => {
	const chat = await newChat("a", "server-chat-3");
	const file = path.join(chat.folders.workspace, "memo.md");
	await writeFile(file, "# Memo\n");
	const item = await inChat(chat, () => publishArtifact(file));
	queue.push((run) => {
		const tool = { toolCallId: "1", toolName: "mcp__de_saram_legal__workbench_publish_artifact" };
		run.say({ type: "tool_execution_start", ...tool, args: { file_path: file } });
		run.say({ type: "tool_execution_end", ...tool, isError: false, result: { content: [{ type: "text", text: "{}" }], structuredContent: { ...item, artifact: item } } });
		run.answer(`Ready: [memo](${item.download_url})`);
	});
	const answer = (await (await ask("Write a memo", { chat: "server-chat-3" })).json()).choices[0].message.content;
	assert.equal(answer.split(":::artifact{").length - 1, 1);
	const link = new URL(item.download_url);
	const reply = await fetch(`${server.url}${link.pathname}${link.search}`);
	assert.equal(reply.status, 200);
	assert.equal(await reply.text(), "# Memo\n");
	assert.equal((await fetch(`${server.url}${link.pathname.replace(/[a-f0-9]{64}/, "0".repeat(64))}${link.search}`)).status, 404);
});

test("the log of a run has its question, tools, answer and end, and none of the server's keys", async () => {
	queue.push((run) => {
		run.say({ type: "tool_execution_start", toolCallId: "1", toolName: "bash", args: { command: "ls" } });
		run.say({ type: "tool_execution_end", toolCallId: "1", toolName: "bash", isError: false, result: { content: [{ type: "text", text: `leaked ${RUNNER_SECRET}` }] } });
		run.answer("Logged.");
	});
	const { id } = await (await ask("Log this", { chat: "server-chat-4" })).json();
	const [day] = (await readdir(path.join(root, "logs", "traces"))).slice(-1);
	const text = await readFile(path.join(root, "logs", "traces", day, id, "trace.json"), "utf8");
	const trace = JSON.parse(text);
	assert.equal(trace.trace.outcome, "completed");
	assert.equal(trace.trace.source, "junior-de-saram");
	assert.equal(trace.tool_calls[0].name, "bash");
	assert.equal(trace.final.answer, "Logged.");
	assert.doesNotMatch(text, new RegExp(`${RUNNER_SECRET}|${API_KEY}`));
});

test("Stop ends Pi, and the chat can go on", async () => {
	const held = new Promise((resolve) => queue.push(resolve));
	const stop = new AbortController();
	const asked = ask("Something long", { chat: "server-chat-5", stream: true, signal: stop.signal }).then((response) => response.text()).catch(() => "stopped");
	const run = await held;
	stop.abort();
	assert.equal(await asked, "stopped");
	for (const deadline = Date.now() + 5_000; !stops.includes(run.body.requestId);) { assert.ok(Date.now() < deadline, "the runner was told to stop"); await delay(20); }
	queue.push((next) => next.answer("Here again."));
	assert.equal((await (await ask("Go on", { chat: "server-chat-5" })).json()).choices[0].message.content, "Here again.");
});

test("two messages of one chat run one after the other", async () => {
	const order = [];
	queue.push((run) => { order.push("first starts"); setTimeout(() => { order.push("first ends"); run.answer("1"); }, 200); }, (run) => { order.push("second starts"); run.answer("2"); });
	await Promise.all([ask("One", { chat: "server-chat-6" }), delay(50).then(() => ask("Two", { chat: "server-chat-6" }))]);
	assert.deepEqual(order, ["first starts", "first ends", "second starts"]);
});

test("when Pi fails, the user gets a fixed text and no detail", async () => {
	for (const fail of [(run) => run.end(1), (run) => run.end(0)]) {
		queue.push(fail);
		const response = await ask("x", { chat: "server-chat-7" });
		assert.equal(response.status, 500);
		assert.equal((await response.json()).error.message, "Junior De Saram could not complete this request. Please retry or contact the administrator.");
	}
	queue.push((run) => run.end(1));
	const streamed = await readStream(await ask("x", { chat: "server-chat-7", stream: true }));
	assert.equal(streamed.answer, "Junior De Saram could not complete this request. Please retry or contact the administrator.");
	assert.equal(streamed.done, true);
});

test("when the firm's sources fail and nothing else was found, the answer says so instead of the AI's own", async () => {
	queue.push((run) => { run.say({ type: "tool_execution_end", toolCallId: "1", toolName: "mcp__de_saram_legal__firm_research", isError: true, result: { content: [] } }); run.answer("A made-up answer."); });
	assert.match((await (await ask("x", { chat: "server-chat-8" })).json()).choices[0].message.content, /^I could not reach the firm’s legal sources/);
});

test("wrong key, no user, no message, a body that is too large, and closed addresses", async () => {
	const before = runs.length;
	const key = { authorization: `Bearer ${API_KEY}` };
	assert.equal((await ask("x", { headers: { authorization: "Bearer wrong" } })).status, 401);
	assert.equal((await fetch(`${server.url}/v1/pi/models`)).status, 401);
	assert.equal((await ask("x", { user: "someone" })).status, 400);
	assert.equal((await ask("x", { chat: "new" })).status, 400);
	assert.equal((await ask("")).status, 400);
	const small = await startServer({ JUNIOR_DE_SARAM_MAX_BODY_BYTES: "2000" });
	const tooLarge = await ask("x".repeat(5000), { to: small });
	assert.equal(tooLarge.status, 413);
	assert.match((await tooLarge.json()).error.message, /^\*\*This is too big for me\.\*\* I can read files up to 50 MB each/);
	// The Drafter's links, which no longer exist (OD3), and anything else.
	for (const address of ["/files/drafts/letter.docx", "/internal/mcp", "/v1/files"]) assert.equal((await fetch(`${server.url}${address}`, { headers: key })).status, 404, address);
	assert.equal((await fetch(`${server.url}/health`)).status, 200);
	assert.equal(runs.length, before, "Pi was never started");
});

test("a full server says so after the waiting time, and is free again afterwards", async () => {
	const busy = await startServer({ DS_SLOTS: "1", DS_SLOT_WAIT_MS: "300" });
	let first;
	const held = new Promise((resolve) => queue.push((run) => { first = run; resolve(); }));
	const waiting = ask("One", { chat: "server-chat-9", to: busy });
	await held;
	const second = await ask("Two", { chat: "server-chat-10", to: busy });
	assert.equal(second.status, 429);
	assert.equal((await second.json()).error.message, "Junior De Saram is busy with other requests right now. Please try again in a few minutes.");
	assert.equal((await usageRecordsOf("server-chat-10", 1)).length, 0, "a busy answer made no model call, so it has no record");
	first.answer("Done.");
	assert.equal((await waiting).status, 200);
	assert.equal((await ask("Three", { chat: "server-chat-10", to: busy })).status, 200);
});

test("the time limit and a file that is too big each get their own clear text, also in a stream", async () => {
	const short = await startServer({ DS_RUN_TIMEOUT_MS: "1000" });
	// A run that never answers is stopped at the limit, as a real runner's Pi would be.
	queue.push(() => {}, () => {});
	const late = await ask("Slow", { chat: "server-chat-limit-1", to: short });
	assert.equal(late.status, 500);
	assert.match((await late.json()).error.message, /^\*\*I stopped, because this took longer than 1 second\*\*, the limit for one message\./);
	const lateStream = await readStream(await ask("Slow", { chat: "server-chat-limit-2", to: short, stream: true }));
	assert.match(lateStream.answer, /^\*\*I stopped, because this took longer than 1 second\*\*/);
	assert.equal(lateStream.done, true);

	const tight = await startServer({ JUNIOR_DE_SARAM_MAX_FILE_BYTES: String(1024 * 1024) });
	const before = runs.length;
	const file = { type: "file", file: { filename: "big.pdf", file_data: `data:application/pdf;base64,${Buffer.alloc(1536 * 1024).toString("base64")}` } };
	const big = await readStream(await ask("", { chat: "server-chat-limit-3", to: tight, stream: true, body: { messages: [{ role: "user", content: [{ type: "text", text: "Read it." }, file] }] } }));
	assert.equal(big.answer, "**This is too big for me.** I can read files up to 1 MB each, and about 45 MB of files in one message. Please send a smaller file, or fewer files at once.");
	// A whole message over the limit: LibreChat shows an error status in a red box, so a stream gets a normal answer.
	const narrow = await startServer({ JUNIOR_DE_SARAM_MAX_BODY_BYTES: String(4 * 1024 * 1024) });
	const whole = await ask("x".repeat(5 * 1024 * 1024), { chat: "server-chat-limit-4", to: narrow, stream: true });
	assert.equal(whole.status, 200);
	assert.equal((await readStream(whole)).answer, "**This is too big for me.** I can read files up to 50 MB each, and about 3 MB of files in one message. Please send a smaller file, or fewer files at once.");
	assert.equal(runs.length, before, "Pi was never started");
});

test("an unfinished answer gets Junior Silva's notes, and the AI service's own text stays in the log only", async () => {
	const ending = (text, stopReason) => (run) => { run.say({ type: "message_end", message: { role: "assistant", content: text ? [{ type: "text", text }] : [], stopReason, errorMessage: "SECRET-UPSTREAM-TEXT" } }); run.end(); };
	queue.push(ending("Half an answer", "length"));
	assert.equal((await (await ask("x", { chat: "server-chat-notes-1" })).json()).choices[0].message.content, "Half an answer\n\n---\n\n**This answer was cut off** because it reached the length limit, so it's incomplete. You can ask me to continue.");
	queue.push(ending("Partly", "error"));
	const partly = (await (await ask("x", { chat: "server-chat-notes-2" })).json()).choices[0].message.content;
	assert.match(partly, /^\*\*This answer isn't complete\.\*\*/);
	assert.ok(partly.endsWith("---\n\nPartly"));
	queue.push(ending("", "error"));
	const nothing = await readStream(await ask("x", { chat: "server-chat-notes-3", stream: true }));
	assert.match(nothing.answer, /^\*\*I couldn't finish this answer\.\*\*/);
	assert.ok(![partly, nothing.answer].some((text) => text.includes("SECRET-UPSTREAM-TEXT")), "the service's text never reaches the chat");
	assert.match(server.log, /Pi's run ended early: error/);
	assert.doesNotMatch(server.log, /SECRET-UPSTREAM-TEXT/);
});

test("it never starts Pi next to its keys", async () => {
	await assert.rejects(startServer({ DS_PI_EXECUTOR: "local", DS_ALLOW_LOCAL_PI: "1" }), /DS_PI_EXECUTOR must be container/);
});

test("it doesn't start without its secrets, or with short ones", async () => {
	for (const name of ["DS_IDENTITY_SECRET", "JUNIOR_DE_SARAM_ARTIFACT_SECRET"]) for (const value of ["", "short"]) await assert.rejects(startServer({ [name]: value }), /must each be at least 32 characters/, name);
	await assert.rejects(startServer({ DS_RUNNER_SECRET: "short" }), /private runner URL and secret are required/);
});
