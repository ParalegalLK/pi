import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { ask, askStreaming, brokenDownloadLink, GEMINI_SETTINGS, GEMINI_TEST_MODEL, GPT_SETTINGS, piProcesses, processSettings, PROXY_REAL_KEY, send, startBridgeWithFakeModel, TEST_MODEL } from "./fake-model/bridge.mjs";
import { agentFolder } from "../core/environment.mjs";
import { startFakeModel } from "./fake-model/server.mjs";

let fake;
let bridge;
let chatNumber = 0;
const newChat = () => `fake-model-chat-${++chatNumber}`;

before(async () => {
	fake = await startFakeModel();
	bridge = await startBridgeWithFakeModel(fake.url);
});

after(async () => {
	await bridge?.close();
	await fake?.close();
});

async function streamEvents(url, body) {
	const response = await fetch(`${url}/v1/messages?beta=true`, { method: "POST", headers: { "Content-Type": "application/json", "x-api-key": "unit-test-key" }, body: JSON.stringify(body) });
	const events = [];
	for (const block of (await response.text()).split("\n\n")) {
		const event = /^event: (.+)$/m.exec(block)?.[1];
		const data = /^data: (.+)$/m.exec(block)?.[1];
		if (event) events.push({ event, data: JSON.parse(data) });
	}
	return { status: response.status, events };
}

async function waitUntil(check, withinMs, label) {
	const deadline = Date.now() + withinMs;
	while (!check()) {
		assert.ok(Date.now() < deadline, `Timed out waiting for ${label}`);
		await delay(25);
	}
}

test("the fake model streams answers, tool calls and cut-offs the way Anthropic does", async () => {
	const own = await startFakeModel();
	try {
		own.script([{ text: "Hello" }, { tool: "legal_validate_draft", input: { file_path: "/x.md" } }, { text: "Long", cutOff: true }]);
		const answer = await streamEvents(own.url, { model: "test-model", messages: [] });
		assert.equal(answer.status, 200);
		assert.deepEqual(answer.events.map((item) => item.event), ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
		assert.equal(answer.events[2].data.delta.text, "Hello");
		assert.equal(answer.events[4].data.delta.stop_reason, "end_turn");

		const toolCall = await streamEvents(own.url, { model: "test-model", messages: [], tools: [{ name: "junior-silva-legal__legal_validate_draft" }] });
		assert.equal(toolCall.events[1].data.content_block.name, "junior-silva-legal__legal_validate_draft", "matched to the name Pi lists");
		assert.deepEqual(JSON.parse(toolCall.events[2].data.delta.partial_json), { file_path: "/x.md" });
		assert.equal(toolCall.events.at(-2).data.delta.stop_reason, "tool_use");

		const cutOff = await streamEvents(own.url, { model: "test-model", messages: [] });
		assert.equal(cutOff.events.at(-2).data.delta.stop_reason, "max_tokens");

		assert.equal(own.requests.length, 3);
		assert.equal(own.requests[0].path, "/v1/messages?beta=true");
		assert.equal(own.requests[0].headers["x-api-key"], "unit-test-key");
		assert.equal(own.requests[0].body.model, "test-model");
	} finally {
		await own.close();
	}
});

test("the fake model streams answers, tool calls and cut-offs the way Gemini does, on Gemini's path", async () => {
	const own = await startFakeModel();
	try {
		own.script([{ text: "Hello" }, { tool: "legal_validate_draft", input: { file_path: "/x.md" } }, { text: "Long", cutOff: true }, { status: 400, error: { code: 400, message: "API key not valid", status: "INVALID_ARGUMENT" } }]);
		const call = async (body) => {
			const response = await fetch(`${own.url}/models/${GEMINI_TEST_MODEL}:streamGenerateContent?alt=sse`, { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": "unit-test-key" }, body: JSON.stringify(body) });
			const text = await response.text();
			return { status: response.status, chunks: [...text.matchAll(/^data: (.+)$/gm)].map((match) => JSON.parse(match[1])), text };
		};
		const answer = await call({ contents: [] });
		assert.equal(answer.status, 200);
		assert.deepEqual(answer.chunks[0].candidates[0].content, { role: "model", parts: [{ text: "Hello" }] });
		assert.equal(answer.chunks[0].candidates[0].finishReason, "STOP");
		assert.equal(answer.chunks[0].modelVersion, GEMINI_TEST_MODEL);

		const toolCall = await call({ contents: [], tools: [{ functionDeclarations: [{ name: "mcp__junior_silva_legal__legal_validate_draft" }] }] });
		assert.deepEqual(toolCall.chunks[0].candidates[0].content.parts, [{ functionCall: { name: "mcp__junior_silva_legal__legal_validate_draft", args: { file_path: "/x.md" } } }], "matched to the name Pi lists");

		const cutOff = await call({ contents: [] });
		assert.equal(cutOff.chunks[0].candidates[0].finishReason, "MAX_TOKENS");

		const error = await call({ contents: [] });
		assert.equal(error.status, 400);
		assert.deepEqual(JSON.parse(error.text), { error: { code: 400, message: "API key not valid", status: "INVALID_ARGUMENT" } });
		assert.equal(own.requests[0].headers["x-goog-api-key"], "unit-test-key");
	} finally {
		await own.close();
	}
});

test("the fake model sends HTTP errors and stream errors", async () => {
	const own = await startFakeModel();
	try {
		own.script([{ status: 401, error: { type: "authentication_error", message: "invalid x-api-key" } }, { text: "Half", streamError: { type: "invalid_request_error", message: "broken" } }]);
		const rejected = await fetch(`${own.url}/v1/messages`, { method: "POST", body: "{}" });
		assert.equal(rejected.status, 401);
		assert.deepEqual(await rejected.json(), { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } });
		const broken = await streamEvents(own.url, { model: "test-model", messages: [] });
		assert.deepEqual(broken.events.map((item) => item.event), ["message_start", "content_block_start", "content_block_delta", "error"]);
		assert.equal(broken.events.at(-1).data.error.message, "broken");
	} finally {
		await own.close();
	}
});

test("real Pi answers through the proxy, which adds the real key, with the real tools listed", async () => {
	fake.script([{ text: "FAKE: A plaint starts a civil action." }]);
	const reply = await ask(bridge, newChat(), "What is a plaint?");
	assert.equal(reply.status, 200);
	assert.equal(reply.answer, "FAKE: A plaint starts a civil action.");
	assert.equal(fake.requests.length, 1);
	const [request] = fake.requests;
	assert.equal(request.path, "/v1/messages?beta=true");
	assert.equal(request.headers["x-api-key"], PROXY_REAL_KEY);
	assert.equal(request.body.model, TEST_MODEL);
	assert.equal(request.body.stream, true);
	assert.ok(request.body.tools.some((tool) => /(^|__)legal_validate_draft$/.test(tool.name)), "the bridge's MCP tools were listed");
	assert.ok(JSON.stringify(request.body.system).includes(`${agentFolder}/skills/`), "the agent's own skills were listed");
});

test("real Pi calls a real tool through the gateway, and gets its real result", async () => {
	fake.script([{ tool: "legal_validate_draft", input: { file_path: "/etc/passwd" } }, { text: "FAKE: the tool could not find that file." }]);
	const reply = await ask(bridge, newChat(), "Check the draft at /etc/passwd.");
	assert.equal(reply.status, 200);
	assert.equal(reply.answer, "FAKE: the tool could not find that file.");
	assert.equal(fake.requests.length, 2);
	assert.match(JSON.stringify(fake.requests[1].body.messages), /File not found in this chat\./);
});

test("with real Pi, a download link the model broke reaches the user repaired, streamed or not", async () => {
	for (const askWith of [ask, askStreaming]) {
		const chatId = newChat();
		const broken = await brokenDownloadLink(bridge, chatId, "Research Note.pdf", "%PDF-1.7 FAKE NOTE");
		fake.script([{ text: `Your research note is ready: [Research Note.pdf](${broken})` }]);
		const reply = await askWith(bridge, chatId, "Send me the research note again.");
		assert.equal(reply.status, 200);
		const link = reply.answer.match(/^Your research note is ready: \[Research Note\.pdf\]\((\S+)\)$/)?.[1];
		assert.match(link, /\/Research%20Note\.pdf\?exp=\d+$/, reply.answer);
		const download = await fetch(link);
		assert.equal(download.status, 200);
		assert.equal(await download.text(), "%PDF-1.7 FAKE NOTE");
	}
	await waitUntil(() => bridge.log.split("Repaired 1 download link(s)").length === 3, 2_000, "both repairs in the log");
});

test("with real Pi, a cut-off answer keeps its text and gets the note", async () => {
	fake.script([{ text: "FAKE-LONG-ANSWER", cutOff: true }]);
	const reply = await ask(bridge, newChat(), "Write a long memo on limitation periods.");
	assert.equal(reply.status, 200);
	assert.ok(reply.answer.startsWith("FAKE-LONG-ANSWER"), reply.answer);
	assert.match(reply.answer, /cut off/);
});

test("with real Pi, a failure partway gives the note on top, and only the log gets the reason", async () => {
	fake.script([{ text: "FAKE-HALF-ANSWER", streamError: { type: "invalid_request_error", message: "FAKE-STREAM-FAILURE" } }]);
	const reply = await askStreaming(bridge, newChat(), "What is a plaint?");
	assert.equal(reply.status, 200);
	assert.match(reply.answer, /^\*\*This answer isn't complete\.\*\*/);
	assert.ok(reply.answer.endsWith("FAKE-HALF-ANSWER"), reply.answer);
	assert.doesNotMatch(reply.answer, /FAKE-STREAM-FAILURE/);
	assert.equal(fake.requests.length, 1, "this failure isn't one Pi retries");
	await waitUntil(() => bridge.log.includes("FAKE-STREAM-FAILURE"), 2_000, "the reason in the log");
});

test("with real Pi, an overloaded model is retried and the user gets a clean answer", async () => {
	fake.script([{ status: 529, error: { type: "overloaded_error", message: "Overloaded" } }, { text: "FAKE-AFTER-RETRY" }]);
	const reply = await ask(bridge, newChat(), "What is a plaint?");
	assert.equal(reply.status, 200);
	assert.equal(reply.answer, "FAKE-AFTER-RETRY");
	assert.equal(fake.requests.length, 2);
});

test("with real Pi, a rejected key says the AI service refused our access, after one request, with no retry", async () => {
	fake.script([{ status: 401, error: { type: "authentication_error", message: "invalid x-api-key" } }]);
	const reply = await ask(bridge, newChat(), "What is a plaint?");
	assert.equal(reply.status, 200);
	assert.match(reply.answer, /^\*\*I couldn't answer, because the AI service refused our access\.\*\* Anthropic \(Claude\) didn't accept our key or account\./);
	assert.doesNotMatch(reply.answer, /x-api-key/);
	assert.equal(fake.requests.length, 1);
});

test("during a run, real Pi holds no model key, and its own settings folder points at the proxy", async () => {
	fake.script([{ hold: true }]);
	const controller = new AbortController();
	const reply = send(bridge, newChat(), "What is a plaint?", { stream: true, signal: controller.signal }).catch(() => undefined);
	let folder;
	try {
		await waitUntil(() => fake.requests.length === 1, 20_000, "Pi to call the model");
		const [pid] = piProcesses(bridge);
		const settings = processSettings(pid);
		for (const name of ["ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY"]) assert.equal(settings[name], undefined, name);
		assert.ok(!Object.values(settings).includes(PROXY_REAL_KEY), "the real key isn't anywhere in Pi's settings");
		assert.match(settings.JS_RUN_TOKEN, /^[a-f0-9]{64}$/);
		assert.equal(settings.PI_OFFLINE, "1");
		folder = settings.PI_CODING_AGENT_DIR;
		assert.equal(path.dirname(folder), path.join(bridge.root, "pi-runs"));
		const models = JSON.parse(readFileSync(path.join(folder, "models.json"), "utf8"));
		const gateway = `http://127.0.0.1:${bridge.port + 1}`;
		assert.deepEqual(models, { providers: Object.fromEntries(["anthropic", "google", "openai"].map((provider) => [provider, { baseUrl: `${gateway}/model/${provider}`, apiKey: "$JS_RUN_TOKEN" }])) });
		// Pi creates an empty auth.json when it starts. It must hold no stored key, which would outrank the token.
		const auth = existsSync(path.join(folder, "auth.json")) ? JSON.parse(readFileSync(path.join(folder, "auth.json"), "utf8")) : {};
		assert.deepEqual(auth, {});
		// Pi takes its tools from the project's .pi/mcp.json, so the run's folder needs none.
		assert.equal(existsSync(path.join(folder, "mcp.json")), false);
	} finally {
		controller.abort();
		await reply;
	}
	await waitUntil(() => !existsSync(folder), 8_000, "the run's settings folder to be removed");
});

test("with real Pi, a 300 KB message reaches the model intact, which a command line couldn't carry", async () => {
	fake.script([{ text: "FAKE: read the long message." }]);
	const long = `Summarise this pasted contract. ${"Clause text. ".repeat(25_000)}`;
	assert.ok(Buffer.byteLength(long) > 300_000);
	const reply = await ask(bridge, newChat(), long);
	assert.equal(reply.status, 200);
	assert.equal(reply.answer, "FAKE: read the long message.");
	assert.ok(JSON.stringify(fake.requests[0].body.messages).includes(long.slice(-1000)), "the end of the message arrived");
});

test("with real Pi, Stop while it waits for the model ends the run, and the chat goes on", async () => {
	fake.script([{ hold: true }, { text: "FAKE-NEXT-ANSWER" }]);
	const chatId = newChat();
	const controller = new AbortController();
	const reply = send(bridge, chatId, "Write a long memo on limitation periods.", { stream: true, signal: controller.signal }).catch(() => undefined);
	await waitUntil(() => fake.requests.length === 1, 20_000, "Pi to call the model");
	assert.ok(piProcesses(bridge).length > 0, "Pi should be running before the Stop");
	controller.abort();
	await reply;
	await waitUntil(() => piProcesses(bridge).length === 0, 5_000, "Pi and its launcher to stop");
	const next = await ask(bridge, chatId, "In one sentence, what is a plaint?");
	assert.equal(next.status, 200);
	assert.equal(next.answer, "FAKE-NEXT-ANSWER");
});

test("with Gemini, real Pi holds no model key, its settings point at the proxy, and a rejected key says so", async () => {
	const own = await startFakeModel();
	const gemini = await startBridgeWithFakeModel(own.url, { environment: GEMINI_SETTINGS });
	try {
		own.script([{ hold: true }]);
		const controller = new AbortController();
		const reply = send(gemini, newChat(), "What is a plaint?", { stream: true, signal: controller.signal }).catch(() => undefined);
		try {
			await waitUntil(() => own.requests.length === 1, 20_000, "Pi to call Gemini");
			const [pid] = piProcesses(gemini);
			const settings = processSettings(pid);
			assert.equal(settings.GEMINI_API_KEY, undefined);
			assert.equal(settings.ANTHROPIC_API_KEY, undefined);
			assert.ok(!Object.values(settings).includes(PROXY_REAL_KEY), "the real key isn't anywhere in Pi's settings");
			const models = JSON.parse(readFileSync(path.join(settings.PI_CODING_AGENT_DIR, "models.json"), "utf8"));
			assert.equal(models.providers.google.baseUrl, `http://127.0.0.1:${gemini.port + 1}/model/google`);
			assert.equal(models.providers.google.apiKey, "$JS_RUN_TOKEN");
			assert.equal(own.requests[0].path, `/models/${GEMINI_TEST_MODEL}:streamGenerateContent?alt=sse`);
			assert.equal(own.requests[0].headers["x-goog-api-key"], PROXY_REAL_KEY, "the proxy swapped the run token for the real key");
		} finally {
			controller.abort();
			await reply;
		}

		own.script([{ status: 400, error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } }]);
		const rejected = await ask(gemini, newChat(), "What is a plaint?");
		assert.equal(rejected.status, 200);
		assert.match(rejected.answer, /^\*\*I couldn't answer, because the AI service refused our access\.\*\* Google \(Gemini\)/);
		assert.doesNotMatch(rejected.answer, /API key/);
	} finally {
		await gemini.close();
		await own.close();
	}
});

// The model's own thinking in LibreChat's Thoughts box (JS_THINKING_DISPLAY=model), in each provider's format.
// The heading's "**" is split across pieces on purpose, as a model's stream can split it.
const SCRIPTED_THINKING = ["**Analyzing the", " Plaint Question*", "*\n\nThe user asks what a plaint is under Sri Lankan civil procedure."];

for (const [provider, settings] of [["Claude", {}], ["Gemini", GEMINI_SETTINGS], ["GPT", GPT_SETTINGS]]) {
	test(`with JS_THINKING_DISPLAY=model, the Thoughts box shows only real Pi's ${provider} thinking, and the answer stays clean`, async () => {
		const own = await startFakeModel();
		const thinkingBridge = await startBridgeWithFakeModel(own.url, { environment: { ...settings, JS_THINKING_DISPLAY: "model" } });
		try {
			own.script([{ thinking: SCRIPTED_THINKING, text: "FAKE: A plaint starts a civil action." }]);
			const reply = await askStreaming(thinkingBridge, newChat(), "What is a plaint?");
			assert.equal(reply.status, 200);
			assert.equal(reply.answer, "FAKE: A plaint starts a civil action.");
			// The model's thinking without its "**" markers, and none of the bridge's fixed step lines.
			assert.equal(reply.thoughts, "Analyzing the Plaint Question\n\nThe user asks what a plaint is under Sri Lankan civil procedure.\n");
		} finally {
			await thinkingBridge.close();
			await own.close();
		}
	});
}

test("by default the Thoughts box keeps today's step lines only, without the model's thinking", async () => {
	fake.script([{ thinking: "FAKE-PRIVATE-WORKING-NOTE", text: "FAKE: done." }]);
	const reply = await askStreaming(bridge, newChat(), "What is a plaint?");
	assert.equal(reply.status, 200);
	assert.equal(reply.answer, "FAKE: done.");
	assert.match(reply.thoughts, /planning the legal work/);
	assert.doesNotMatch(reply.thoughts, /FAKE-PRIVATE-WORKING-NOTE/);
});
