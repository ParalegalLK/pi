import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { runInChat } from "../../../bridge/core/chat-scope.mjs";
import { requestCompletion } from "../../../bridge/core/http.mjs";
import { research } from "../tools/rag.mjs";

// RAG Chat Server's usage note: the real token count of its whole research run, on its final chunk (C0).
const RAG_USAGE = { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens_details: { reasoning_tokens: 50 } };
const METERING = { requestId: "chatcmpl-test-request", userId: "6aeb1539c0d293be53e05d50", conversationId: "3671c914-1d3b-5cf0-aecf-90f095522854", messageId: "f9c088a4-0000-5000-8000-000000000000" };
const calls = [];
let server;
let url;

// A pretend RAG Chat Server. It records each call, and answers in a stream that ends with its usage note, as
// the real one does. A call with x-test-json gets one JSON answer instead.
before(async () => {
	server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		calls.push({ headers: { ...req.headers }, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
		if (req.headers["x-test-json"]) {
			res.writeHead(200, { "Content-Type": "application/json" });
			return res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "FAKE-RAG JSON answer." }, finish_reason: "stop" }], usage: RAG_USAGE }));
		}
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.write(": keep-alive\n\n");
		res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "FAKE-RAG answer." }, finish_reason: null }] })}\n\n`);
		res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: RAG_USAGE })}\n\n`);
		res.end("data: [DONE]\n\n");
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	url = `http://127.0.0.1:${server.address().port}`;
	process.env.RAG_BASE_URL = url;
	process.env.RAG_API_KEY = "test-rag-key";
});

after(() => new Promise((resolve) => server.close(resolve)));

function usageHeadersSent(call) {
	return Object.fromEntries(Object.entries(call.headers).filter(([name]) => name.startsWith("x-librechat-") || name.startsWith("x-usage-")));
}

test("research tells RAG who asked, and keeps RAG's usage for the request", async () => {
	calls.length = 0;
	const metering = { ...METERING, toolUsage: [] };
	const result = await runInChat({ folders: {}, metering }, () => research({ question: "What is a plaint?" }));

	assert.equal(result.answer, "FAKE-RAG answer.");
	assert.deepEqual(metering.toolUsage, [RAG_USAGE]);
	assert.equal(calls.length, 1);
	assert.deepEqual(usageHeadersSent(calls[0]), {
		"x-librechat-user-id": METERING.userId,
		"x-librechat-conversation-id": METERING.conversationId,
		"x-librechat-message-id": METERING.messageId,
		"x-usage-caller": "junior-silva",
		"x-usage-parent-request": "chatcmpl-test-request",
	});
	assert.equal(calls[0].headers.authorization, "Bearer test-rag-key");
	assert.doesNotMatch(JSON.stringify(calls[0].body), new RegExp(`${METERING.userId}|${METERING.conversationId}`), "IDs go in headers, not in the question");
});

test("without a message ID, RAG still gets the other IDs", async () => {
	calls.length = 0;
	const metering = { ...METERING, messageId: null, toolUsage: [] };
	await runInChat({ folders: {}, metering }, () => research({ question: "What is a plaint?" }));
	assert.equal(calls[0].headers["x-librechat-message-id"], undefined);
	assert.equal(calls[0].headers["x-usage-parent-request"], "chatcmpl-test-request");
});

test("a chat without metering, like the native CLI's, sends no IDs and still gets its answer", async () => {
	calls.length = 0;
	const result = await runInChat({ folders: {} }, () => research({ question: "What is a plaint?" }));
	assert.equal(result.answer, "FAKE-RAG answer.");
	assert.deepEqual(usageHeadersSent(calls[0]), {});
});

test("requestCompletion passes a JSON answer's usage on too, and returns the same text as before", async () => {
	const seen = [];
	const init = { method: "POST", headers: { "Content-Type": "application/json", "x-test-json": "1" }, body: "{}" };
	assert.equal(await requestCompletion(`${url}/v1/chat/completions`, init, "Test", 10_000, () => {}, (usage) => seen.push(usage)), "FAKE-RAG JSON answer.");
	assert.deepEqual(seen, [RAG_USAGE]);
	// Callers that pass no usage callback, such as the Translator's and the Reviewer's, work as before.
	assert.equal(await requestCompletion(`${url}/v1/chat/completions`, init, "Test"), "FAKE-RAG JSON answer.");
});
