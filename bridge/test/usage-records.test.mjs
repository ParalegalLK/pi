import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { GPT_SETTINGS, GPT_TEST_MODEL, send, startBridgeWithFakeModel, TEST_MODEL } from "./fake-model/bridge.mjs";
import { startFakeModel } from "./fake-model/server.mjs";

// The test bridge's LibreChat user, and a reply ID like the one LibreChat sends for {{LIBRECHAT_BODY_MESSAGEID}}.
const USER = "aaaaaaaaaaaaaaaaaaaaaa40";
const MESSAGE = "reply-message-0001";
// RAG Chat Server's usage note for its whole research run, on its final chunk.
const RAG_USAGE = { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens_details: { reasoning_tokens: 50 } };
let fake;
let rag;
let bridge;
let chatNumber = 0;
const newChat = () => `usage-records-chat-${++chatNumber}`;

// A pretend RAG Chat Server. It records each research call, and ends its answer with its usage note.
async function startFakeRag() {
	const calls = [];
	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		calls.push({ headers: { ...req.headers }, body: Buffer.concat(chunks).toString("utf8") });
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "FAKE-RAG: A plaint starts a civil action." }, finish_reason: null }] })}\n\n`);
		res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: RAG_USAGE })}\n\n`);
		res.end("data: [DONE]\n\n");
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((resolve) => server.close(resolve)) };
}

before(async () => {
	fake = await startFakeModel();
	rag = await startFakeRag();
	// No MongoDB, so records go to the spool, which defaults to usage-spool in the data root. A developer's own
	// .env must not choose the models either: the bridge reads it for any setting the test leaves unset.
	bridge = await startBridgeWithFakeModel(fake.url, { environment: { RAG_BASE_URL: rag.url, RAG_API_KEY: "test-rag-key", USAGE_MONGO_URI: "", USAGE_SPOOL_DIR: "", JS_ALLOWED_MODELS: "" } });
});

after(async () => {
	await bridge?.close();
	await rag?.close();
	await fake?.close();
});

async function waitUntil(check, withinMs, label) {
	const deadline = Date.now() + withinMs;
	while (!check()) {
		assert.ok(Date.now() < deadline, `Timed out waiting for ${label}`);
		await delay(25);
	}
}

// The bridge writes a record in the background, just after the answer, so this waits for it.
async function recordsWhere(match, label, from = bridge) {
	const directory = path.join(from.root, "usage-spool");
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		const records = [];
		for (const name of await readdir(directory).catch(() => [])) {
			for (const line of (await readFile(path.join(directory, name), "utf8")).split("\n")) if (line) records.push(JSON.parse(line));
		}
		const found = records.filter(match);
		if (found.length) return found;
		await delay(50);
	}
	assert.fail(`No usage record for ${label}. The bridge's log ends: ${from.log.slice(-3000)}`);
}

// The fake model's calls. Each reports 1 input token and 1 output token, the way Anthropic counts them.
const modelCalls = () => fake.requests.filter((request) => request.path.startsWith("/v1/messages")).length;

test("an answer that used RAG: LibreChat's meter gets Pi's and RAG's tokens, and RAG can join its record to Pi's", async () => {
	const chat = newChat();
	rag.calls.length = 0;
	fake.script([{ tool: "rag_chat_research", input: { question: "What is a plaint?", delivery_mode: "direct_answer" } }, { text: "FAKE: answered from the research." }]);
	const response = await send(bridge, chat, "What is a plaint under Sri Lankan law?", { headers: { "x-librechat-message-id": MESSAGE } });
	const body = await response.json();
	assert.equal(response.status, 200, JSON.stringify(body));
	assert.equal(rag.calls.length, 1, `Pi should call RAG once. The bridge's log ends: ${bridge.log.slice(-2000)}`);
	const calls = modelCalls();

	// RAG got who asked, with this request as the parent of its own record.
	const headers = rag.calls[0].headers;
	assert.equal(headers["x-librechat-user-id"], USER);
	assert.equal(headers["x-librechat-conversation-id"], chat);
	assert.equal(headers["x-librechat-message-id"], MESSAGE);
	assert.equal(headers["x-usage-caller"], "junior-silva");
	assert.equal(headers["x-usage-parent-request"], body.id);

	assert.deepEqual(body.usage, {
		prompt_tokens: calls + RAG_USAGE.prompt_tokens,
		completion_tokens: calls + RAG_USAGE.completion_tokens,
		total_tokens: 2 * calls + RAG_USAGE.total_tokens,
		prompt_tokens_details: { cached_tokens: RAG_USAGE.prompt_tokens_details.cached_tokens },
		completion_tokens_details: { reasoning_tokens: RAG_USAGE.completion_tokens_details.reasoning_tokens },
	}, "Pi's calls plus RAG's whole run");

	// Pi's record has Pi's calls only: RAG records its own.
	const [record] = await recordsWhere((event) => event.request_id === body.id, body.id);
	assert.equal(record.product, "junior-silva");
	assert.equal(record.service, "pi");
	assert.equal(record.status, "success");
	assert.equal(record.user_id, USER);
	assert.equal(record.conversation_id, chat);
	assert.equal(record.message_id, MESSAGE);
	assert.equal(record.parent_request_id, null);
	assert.deepEqual(record.models.map((model) => [model.provider, model.model, model.calls]), [["anthropic", TEST_MODEL, calls]]);
	assert.deepEqual(record.totals, { calls, input: calls, cached_input: 0, cache_write: 0, output: calls, thinking: 0 });
	assert.ok(record.cost_estimate_usd >= 0);
	assert.doesNotMatch(JSON.stringify(record), /plaint|FAKE/i, "no chat text");
});

test("an answer without RAG: LibreChat's meter and the record show Pi's tokens, as before", async () => {
	const chat = newChat();
	rag.calls.length = 0;
	fake.script([{ text: "FAKE: A plaint starts a civil action." }]);
	const response = await send(bridge, chat, "What is a plaint?");
	const body = await response.json();
	assert.equal(response.status, 200, JSON.stringify(body));
	assert.equal(rag.calls.length, 0);
	const calls = modelCalls();
	assert.deepEqual(body.usage, { prompt_tokens: calls, completion_tokens: calls, total_tokens: 2 * calls, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } });
	const [record] = await recordsWhere((event) => event.request_id === body.id, body.id);
	assert.equal(record.message_id, null, "this request had no message ID");
	assert.equal(record.totals.calls, calls);
});

test("a stopped run is recorded as stopped, with the model calls Pi had made", async () => {
	const chat = newChat();
	fake.script([{ tool: "legal_validate_draft", input: { file_path: "/x.md" } }, { hold: true }]);
	const controller = new AbortController();
	const reply = send(bridge, chat, "Check the draft at /x.md.", { stream: true, signal: controller.signal }).catch(() => undefined);
	await waitUntil(() => modelCalls() === 2, 20_000, "Pi's second model call");
	controller.abort();
	await reply;
	const records = await recordsWhere((event) => event.conversation_id === chat, `the stopped chat ${chat}`);
	assert.equal(records.length, 1, "one record per request");
	assert.equal(records[0].status, "stopped");
	assert.equal(records[0].error_type, undefined);
	assert.ok(records[0].totals.input >= 1, "the finished call's tokens are kept");
});

test("a GPT answer is recorded with its cached tokens, its thinking and its cost, and LibreChat's meter gets the same", async () => {
	const gpt = await startBridgeWithFakeModel(fake.url, { environment: { ...GPT_SETTINGS, USAGE_MONGO_URI: "", USAGE_SPOOL_DIR: "", JS_ALLOWED_MODELS: "" } });
	try {
		// OpenAI counts the cached tokens as part of the input, and the thinking as part of the output.
		fake.script([{ thinking: "Planning.", text: "FAKE: A plaint starts a civil action.", usage: { input_tokens: 1200, output_tokens: 50, total_tokens: 1250, input_tokens_details: { cached_tokens: 1000 }, output_tokens_details: { reasoning_tokens: 30 } } }]);
		const response = await send(gpt, newChat(), "What is a plaint?");
		const body = await response.json();
		assert.equal(response.status, 200, JSON.stringify(body));
		assert.equal(fake.requests.length, 1);
		assert.deepEqual(body.usage, { prompt_tokens: 1200, completion_tokens: 50, total_tokens: 1250, prompt_tokens_details: { cached_tokens: 1000 }, completion_tokens_details: { reasoning_tokens: 30 } });
		const [record] = await recordsWhere((event) => event.request_id === body.id, body.id, gpt);
		// GPT-6.1 Sol costs $2 for a million new input tokens, $0.10 for cached ones and $10 for output.
		assert.deepEqual(record.models, [{ provider: "openai", model: GPT_TEST_MODEL, reported_models: [], calls: 1, input: 200, cached_input: 1000, cache_write: 0, output: 50, thinking: 30, cost_estimate_usd: 0.001 }]);
		assert.deepEqual(record.totals, { calls: 1, input: 200, cached_input: 1000, cache_write: 0, output: 50, thinking: 30 });
	} finally {
		await gpt.close();
	}
});
