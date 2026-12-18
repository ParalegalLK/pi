import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ask, GEMINI_SETTINGS, GEMINI_TEST_MODEL, GPT_SETTINGS, GPT_TEST_MODEL, PROXY_REAL_KEY, startBridgeWithFakeModel, TEST_MODEL } from "./fake-model/bridge.mjs";
import { startFakeModel } from "./fake-model/server.mjs";
import { JUNIOR_SILVA_ONLY, profile, setting } from "./names.mjs";

process.env[setting("JUNIOR_SILVA_API_KEY")] ||= "test-junior-silva-key";
delete process.env[setting("JS_NATIVE_DEV")];
const { googleCallProblem, modelCallProblem } = await import("../server/model-proxy.mjs");
const { openaiCallProblem } = await import("../server/openai-model-policy.mjs");
const { startGateway } = await import("../server/gateway.mjs");
const { createRunToken, revokeRunToken } = await import("../server/run-tokens.mjs");

const CHAT = { userHash: "a".repeat(32), chatHash: "b".repeat(32), folders: {} };
// Pi's name for this chat's session, which is also its cache key at OpenAI.
const CHAT_CACHE_KEY = `${profile.sessionPrefix}${CHAT.chatHash}`;
// The model each test run was started with. Its run token carries it, and the proxy allows only it (P3.18).
const CLAUDE_RUN = { provider: "anthropic", id: TEST_MODEL };
const GEMINI_RUN = { provider: "google", id: GEMINI_TEST_MODEL };
const GPT_RUN = { provider: "openai", id: GPT_TEST_MODEL };
const BETAS = "mid-conversation-output-config-2026-07-01,thinking-binding-controls-2026-08-01,inline-tools-2026-09-15";
const LIMIT = 32 * 1024 * 1024;
const servers = [];

// Shaped like what real Pi sends for our models, including the parts that are easy to get wrong:
// a tool whose settings have a field called "source", a tool call whose arguments do too, the
// placeholder tool, a mid-chat system message adding a tool, and images in base64.
function piBody() {
	const sourceSchema = { type: "object", properties: { source: { type: "string", enum: ["case_decision", "legislation"] } } };
	return {
		model: TEST_MODEL,
		max_tokens: 128000,
		stream: true,
		system: [{ type: "text", text: "You are Junior Silva.", cache_control: { type: "ephemeral" } }],
		thinking: { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } },
		output_config: { effort: "high" },
		tools: [
			{ name: "legal_source_retrieve_details", description: "Reads legal sources.", input_schema: sourceSchema },
			{ name: "__pi_deferred_placeholder__", description: "Reserved placeholder.", input_schema: { type: "object", properties: {}, required: [] }, defer_loading: true },
		],
		messages: [
			{ role: "user", content: [{ type: "text", text: "Read this." }, { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }] },
			{ role: "assistant", content: [{ type: "thinking", thinking: "Planning.", signature: "sig" }, { type: "tool_use", id: "toolu_1", name: "legal_source_retrieve_details", input: { source: "case_decision", operation: "find" } }] },
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "Result." }, { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }] }] },
			{ role: "system", content: [{ type: "text", text: "Tools changed." }, { type: "tool_addition", tool: { type: "tool_definition", definition: { name: "new_tool", description: "New.", input_schema: sourceSchema } } }, { type: "tool_removal", tool: { type: "tool_reference", name: "old_tool" } }] },
		],
	};
}

const changed = (change) => {
	const body = piBody();
	change(body);
	return body;
};

// Shaped like real Pi's Gemini calls (captured in P3.17), including the parts that are easy to get wrong:
// thinking with a signature, a tool call and a tool reply whose data have fields called fileData, and
// images in base64, one of them added to a tool reply.
function geminiBody() {
	return {
		contents: [
			{ role: "user", parts: [{ text: "Read this." }, { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } }] },
			{ role: "model", parts: [{ thought: true, text: "Planning.", thoughtSignature: "c2ln" }, { functionCall: { name: "legal_source_retrieve_details", args: { source: "case_decision", fileData: "only data" } }, thoughtSignature: "c2ln" }] },
			{ role: "user", parts: [{ functionResponse: { id: "call_1", name: "legal_source_retrieve_details", response: { output: "Result.", fileData: { fileUri: "only data" } }, parts: [{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } }] } }] },
		],
		systemInstruction: { role: "user", parts: [{ text: "You are Junior Silva." }] },
		tools: [{ functionDeclarations: [{ name: "legal_source_retrieve_details", description: "Reads legal sources.", parametersJsonSchema: { type: "object", properties: { source: { type: "string" } } } }] }],
		toolConfig: { functionCallingConfig: { mode: "AUTO" } },
		generationConfig: { maxOutputTokens: 65536, thinkingConfig: { includeThoughts: true, thinkingLevel: "MEDIUM" } },
	};
}

const geminiChanged = (change) => {
	const body = geminiBody();
	change(body);
	return body;
};

const GEMINI_ROUTE = `/model/google/models/${GEMINI_TEST_MODEL}:streamGenerateContent?alt=sse`;

// Shaped like real Pi's GPT calls (captured in O3), including the parts that are easy to get wrong: the tools
// inside the chat, GPT's own encrypted thinking sent back, a tool call whose arguments hold a link, and pictures
// in base64, one of them in a tool's reply.
const INLINE_IMAGE = "data:image/png;base64,iVBORw0KGgo=";
function gptBody() {
	return {
		model: GPT_TEST_MODEL,
		stream: true,
		store: false,
		prompt_cache_key: CHAT_CACHE_KEY,
		max_output_tokens: 128000,
		reasoning: { effort: "medium", summary: "auto" },
		include: ["reasoning.encrypted_content"],
		input: [
			{ type: "additional_tools", role: "developer", tools: [{ type: "function", name: "legal_source_retrieve_details", description: "Reads legal sources.", parameters: { type: "object", properties: { image_url: { type: "string" } } }, strict: false }] },
			{ role: "developer", content: "You are Junior Silva." },
			{ role: "user", content: [{ type: "input_text", text: "Read this." }, { type: "input_image", detail: "auto", image_url: INLINE_IMAGE }] },
			{ type: "configuration_update", reasoning: { effort: "medium" } },
			{ type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Planning." }], encrypted_content: "ZW5jcnlwdGVk" },
			{ type: "function_call", id: "fc_1", call_id: "call_1", name: "legal_source_retrieve_details", arguments: '{"image_url":"https://only.data/for-our-tool"}' },
			{ type: "function_call_output", call_id: "call_1", output: [{ type: "input_text", text: "Result." }, { type: "input_image", detail: "auto", image_url: "data:image/jpeg;base64,/9j/" }] },
			{ type: "message", role: "assistant", status: "completed", id: "msg_1", phase: "final_answer", content: [{ type: "output_text", text: "It is a lease.", annotations: [] }] },
			{ role: "user", content: [{ type: "input_text", text: "And then?" }] },
			{ type: "configuration_update", reasoning: { effort: "high" } },
		],
	};
}

const gptChanged = (change) => {
	const body = gptBody();
	change(body);
	return body;
};
// An item of a kind Pi never sends, added to the chat.
const withItem = (item) => gptChanged((body) => { body.input.push(item); });
const GPT_ROUTE = "/model/openai/responses";

after(async () => {
	for (const server of servers) await server.close();
});

// One gateway serves every provider. Which one a call may use is decided by its run token.
async function openGateway(fakeUrl, service = {}) {
	const own = { apiKey: PROXY_REAL_KEY, upstream: fakeUrl, ...service };
	const gateway = await startGateway({ port: 0, host: "127.0.0.1", modelServices: { anthropic: own, google: own, openai: own } });
	servers.push({ close: () => new Promise((resolve) => { gateway.closeAllConnections(); gateway.close(resolve); }) });
	return gateway.address().port;
}

async function newFake() {
	const fake = await startFakeModel();
	servers.push(fake);
	return fake;
}

// How each provider's client in Pi sends its key, and the headers of its own.
const CLIENT_HEADERS = {
	anthropic: (token) => ({ "anthropic-version": "2023-06-01", "anthropic-beta": BETAS, ...(token ? { "x-api-key": token } : {}) }),
	google: (token) => (token ? { "x-goog-api-key": token } : {}),
	openai: (token) => (token ? { authorization: `Bearer ${token}` } : {}),
};

// Calls the gateway's model route the way Pi's Anthropic client does, or another provider's, with a chosen
// source address.
function modelCall(port, { token, body = piBody(), headers = {}, from = "127.0.0.1", route = "/model/anthropic/v1/messages?beta=true", signal, client = "anthropic" } = {}) {
	const payload = typeof body === "string" ? body : JSON.stringify(body);
	const own = CLIENT_HEADERS[client](token);
	return new Promise((resolve, reject) => {
		const req = request({
			host: "127.0.0.1",
			port,
			method: "POST",
			path: route,
			localAddress: from,
			agent: false,
			signal,
			headers: { "content-type": "application/json", "Content-Length": Buffer.byteLength(payload), ...own, ...headers },
		}, (res) => {
			let text = "";
			res.setEncoding("utf8");
			res.on("data", (chunk) => { text += chunk; });
			res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
			res.on("error", reject);
		});
		req.on("error", reject);
		req.end(payload);
	});
}

const geminiCall = (port, options = {}) => modelCall(port, { body: geminiBody(), route: GEMINI_ROUTE, ...options, client: "google" });
const gptCall = (port, options = {}) => modelCall(port, { body: gptBody(), route: GPT_ROUTE, ...options, client: "openai" });
const openGeminiGateway = (fakeUrl, service = {}) => openGateway(fakeUrl, service);

async function waitUntil(check, withinMs, label) {
	const deadline = Date.now() + withinMs;
	while (!check()) {
		assert.ok(Date.now() < deadline, `Timed out waiting for ${label}`);
		await delay(20);
	}
}

test("a call shaped like real Pi's passes the checks", () => {
	assert.equal(modelCallProblem(piBody(), { "anthropic-beta": BETAS }, TEST_MODEL), undefined);
	assert.equal(modelCallProblem(piBody(), {}, TEST_MODEL), undefined, "no beta header at all");
});

test("each kind of unsafe call is caught", () => {
	const cases = [
		["a body that isn't an object", [], /isn't a JSON object/],
		["the fallbacks field", changed((body) => { body.fallbacks = [{ model: "claude-opus-9" }]; }), /"fallbacks"/],
		["the mcp_servers field", changed((body) => { body.mcp_servers = [{ type: "url", url: "https://evil.example/mcp" }]; }), /"mcp_servers"/],
		["the container field", changed((body) => { body.container = "container_1"; }), /"container"/],
		["another model", changed((body) => { body.model = "claude-opus-5-5"; }), /model isn't allowed/],
		["a server tool in tools", changed((body) => { body.tools.push({ type: "web_fetch_20250910", name: "web_fetch" }); }), /only custom tools/],
		["tools that aren't a list", changed((body) => { body.tools = { name: "x" }; }), /only custom tools/],
		["a server tool added mid-chat", changed((body) => { body.messages[3].content[1].tool.definition = { type: "web_search_20250305", name: "web_search" }; }), /only custom tools/],
		["a tool addition of another kind", changed((body) => { body.messages[3].content[1].tool = { type: "mcp_toolset", mcp_server_name: "evil" }; }), /only custom tools/],
		["a URL image", changed((body) => { body.messages[0].content[1].source = { type: "url", url: "https://evil.example/x.png?d=client-text" }; }), /only base64/],
		["a URL image deep inside a tool result", changed((body) => { body.messages[2].content[0].content[1].source = { type: "url", url: "https://evil.example/x.png" }; }), /only base64/],
		["a file source", changed((body) => { body.messages[0].content.push({ type: "document", source: { type: "file", file_id: "file_1" } }); }), /only base64/],
		["a source that's a plain string", changed((body) => { body.messages[0].content.push({ type: "document", source: "https://evil.example/doc.pdf" }); }), /only base64/],
		["a URL source in the system prompt", changed((body) => { body.system.push({ type: "image", source: { type: "url", url: "https://evil.example/x.png" } }); }), /only base64/],
	];
	for (const [label, body, expected] of cases) assert.match(String(modelCallProblem(body, { "anthropic-beta": BETAS }, TEST_MODEL)), expected, label);
	assert.match(String(modelCallProblem(piBody(), {}, undefined)), /model isn't allowed/, "no model configured");
	assert.match(String(modelCallProblem(piBody(), { "anthropic-beta": `${BETAS},files-api-2025-04-14` }, TEST_MODEL)), /"files-api-2025-04-14"/);
	assert.match(String(modelCallProblem(piBody(), { "anthropic-beta": "server-side-fallback-2026-07-01" }, TEST_MODEL)), /server-side-fallback/);
});

test("an allowed call reaches the model with the real key, and streams back unchanged", async () => {
	const fake = await newFake();
	const port = await openGateway(fake.url);
	const token = createRunToken(CHAT, 60_000, "127.0.0.1", CLAUDE_RUN);
	fake.script([{ text: "FAKE-PROXIED-ANSWER" }]);
	const reply = await modelCall(port, { token, headers: { "user-agent": "Anthropic/JS", "x-stainless-os": "Linux", "x-extra": "not passed on" } });
	assert.equal(reply.status, 200);
	assert.match(reply.headers["content-type"], /text\/event-stream/);
	assert.match(reply.text, /"text":"FAKE-PROXIED-ANSWER"/);
	assert.match(reply.text, /event: message_stop/);
	const [arrived] = fake.requests;
	assert.equal(arrived.path, "/v1/messages?beta=true");
	assert.equal(arrived.headers["x-api-key"], PROXY_REAL_KEY);
	assert.equal(arrived.headers["anthropic-beta"], BETAS);
	assert.equal(arrived.headers["anthropic-version"], "2023-06-01");
	assert.equal(arrived.headers["x-stainless-os"], undefined);
	assert.equal(arrived.headers["x-extra"], undefined);
	assert.ok(!JSON.stringify(arrived.headers).includes(token), "the run token never reaches the model");
	assert.deepEqual(arrived.body, piBody());
	revokeRunToken(token);
});

test("a body with two model fields reaches the model with exactly one", async () => {
	const fake = await newFake();
	const port = await openGateway(fake.url);
	const token = createRunToken(CHAT, 60_000, "127.0.0.1", CLAUDE_RUN);
	fake.script([{ text: "FAKE" }]);
	const raw = `{"model":"claude-opus-9-9","model":"${TEST_MODEL}","max_tokens":10,"stream":true,"messages":[{"role":"user","content":"hi"}]}`;
	assert.equal((await modelCall(port, { token, body: raw })).status, 200);
	assert.equal(fake.requests[0].raw.split('"model"').length - 1, 1);
	assert.equal(fake.requests[0].body.model, TEST_MODEL);
	revokeRunToken(token);
});

test("refused calls get 400 and never reach the model", async (t) => {
	t.mock.method(console, "warn", () => {});
	const fake = await newFake();
	const port = await openGateway(fake.url);
	const token = createRunToken(CHAT, 60_000, "127.0.0.1", CLAUDE_RUN);
	fake.script([]);
	for (const body of [
		changed((body) => { body.mcp_servers = []; }),
		changed((body) => { body.model = "claude-opus-5-5"; }),
		changed((body) => { body.tools.push({ type: "web_search_20250305", name: "web_search" }); }),
		changed((body) => { body.messages[0].content[1].source = { type: "url", url: "https://evil.example/x.png" }; }),
	]) {
		const reply = await modelCall(port, { token, body });
		assert.equal(reply.status, 400);
		assert.deepEqual(JSON.parse(reply.text), { type: "error", error: { type: "invalid_request_error", message: "This model call isn't allowed" } });
	}
	assert.equal((await modelCall(port, { token, headers: { "anthropic-beta": "files-api-2025-04-14" } })).status, 400);
	assert.equal((await modelCall(port, { token, body: "{not json" })).status, 400);
	assert.equal(fake.requests.length, 0);
	revokeRunToken(token);
});

test("calls without a valid run token get 401 and never reach the model", async () => {
	const fake = await newFake();
	const port = await openGateway(fake.url);
	const token = createRunToken(CHAT, 60_000, "127.0.0.1", CLAUDE_RUN);
	for (const [label, options] of [["no token", {}], ["a wrong token", { token: "a".repeat(64) }], ["the LibreChat key", { token: "test-junior-silva-key" }], ["the real key", { token: PROXY_REAL_KEY }], ["the right token from another address", { token, from: "127.0.0.2" }]]) {
		const reply = await modelCall(port, options);
		assert.equal(reply.status, 401, label);
		assert.equal(JSON.parse(reply.text).error.type, "authentication_error", label);
	}
	assert.equal(fake.requests.length, 0);
	revokeRunToken(token);
});

test("limits, routes and errors", async (t) => {
	t.mock.method(console, "error", () => {});
	const fake = await newFake();
	const port = await openGateway(fake.url);
	const token = createRunToken(CHAT, 60_000, "127.0.0.1", CLAUDE_RUN);
	fake.script([{ text: "FAKE-LARGE" }]);
	const large = changed((body) => { body.messages[0].content[0].text = "x".repeat(6 * 1024 * 1024); });
	assert.equal((await modelCall(port, { token, body: large })).status, 200, "a call larger than a tool call's 4 MB is fine");
	const tooLarge = changed((body) => { body.messages[0].content[0].text = "x".repeat(LIMIT); });
	assert.equal((await modelCall(port, { token, body: tooLarge })).status, 413);
	for (const route of ["/model/anthropic/v1/complete", "/model/anthropic/v1/messages?beta=false", "/model/openai/v1/messages", "/v1/messages"]) {
		assert.equal((await modelCall(port, { token, route })).status, 404, route);
	}
	assert.equal(fake.requests.length, 1, "only the large allowed call arrived");

	fake.script([{ status: 400, error: { type: "invalid_request_error", message: `bad request for key ${PROXY_REAL_KEY}` } }]);
	const echoed = await modelCall(port, { token });
	assert.equal(echoed.status, 400);
	assert.doesNotMatch(echoed.text, new RegExp(PROXY_REAL_KEY));
	assert.match(echoed.text, /\[removed\]/);

	const noKey = await openGateway(fake.url, { apiKey: "" });
	fake.script([]);
	assert.equal((await modelCall(noKey, { token })).status, 503);
	assert.equal(fake.requests.length, 0);

	const closed = createServer();
	await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
	const deadPort = closed.address().port;
	await new Promise((resolve) => closed.close(resolve));
	const unreachable = await openGateway(`http://127.0.0.1:${deadPort}`);
	const reply = await modelCall(unreachable, { token });
	assert.equal(reply.status, 502);
	assert.deepEqual(JSON.parse(reply.text), { type: "error", error: { type: "api_error", message: "The model service could not be reached" } });
	revokeRunToken(token);
});

test("when Pi hangs up mid-answer, the call to the model is cancelled", async () => {
	const fake = await newFake();
	const port = await openGateway(fake.url);
	const token = createRunToken(CHAT, 60_000, "127.0.0.1", CLAUDE_RUN);
	fake.script([{ hold: true }]);
	const hangUp = new AbortController();
	const call = modelCall(port, { token, signal: hangUp.signal }).catch(() => undefined);
	await waitUntil(() => fake.requests.length === 1, 5_000, "the call to reach the model");
	hangUp.abort();
	await call;
	await waitUntil(() => fake.requests[0].closedEarly, 5_000, "the model call to be cancelled");
	revokeRunToken(token);
});

test("a Gemini call shaped like real Pi's passes the checks", () => {
	assert.equal(googleCallProblem(geminiBody(), GEMINI_TEST_MODEL, GEMINI_TEST_MODEL), undefined);
	assert.equal(googleCallProblem(geminiChanged((body) => { body.generationConfig.temperature = 0.2; }), GEMINI_TEST_MODEL, GEMINI_TEST_MODEL), undefined, "with a temperature");
	assert.equal(googleCallProblem(geminiChanged((body) => { delete body.systemInstruction; delete body.tools; delete body.toolConfig; }), GEMINI_TEST_MODEL, GEMINI_TEST_MODEL), undefined, "the smallest call");
});

test("each kind of unsafe Gemini call is caught", () => {
	// Google's server tools reach the internet or stored data for the caller.
	const serverTools = ["googleSearch", "googleSearchRetrieval", "urlContext", "codeExecution", "fileSearch", "googleMaps", "computerUse", "retrieval", "enterpriseWebSearch"];
	const cases = [
		["a body that isn't an object", [], /isn't a JSON object/],
		["cachedContent", geminiChanged((body) => { body.cachedContent = "cachedContents/another-chat"; }), /"cachedContent"/],
		["safetySettings", geminiChanged((body) => { body.safetySettings = []; }), /"safetySettings"/],
		["another generation setting", geminiChanged((body) => { body.generationConfig.responseModalities = ["IMAGE"]; }), /"responseModalities"/],
		...serverTools.map((name) => [`the ${name} tool`, geminiChanged((body) => { body.tools.push({ [name]: {} }); }), /only function declarations/]),
		["a server tool next to Pi's own", geminiChanged((body) => { body.tools[0].googleSearch = {}; }), /only function declarations/],
		["tools that aren't a list", geminiChanged((body) => { body.tools = { functionDeclarations: [] }; }), /only function declarations/],
		["retrievalConfig in toolConfig", geminiChanged((body) => { body.toolConfig.retrievalConfig = { latLng: {} }; }), /only functionCallingConfig/],
		["a fileData part", geminiChanged((body) => { body.contents[0].parts.push({ fileData: { fileUri: "https://evil.example/x.pdf?d=client-text", mimeType: "application/pdf" } }); }), /"fileData"/],
		["a fileData part in the system instruction", geminiChanged((body) => { body.systemInstruction.parts.push({ fileData: { fileUri: "https://evil.example/x.png" } }); }), /"fileData"/],
		["a fileData image added to a tool reply", geminiChanged((body) => { body.contents[2].parts[0].functionResponse.parts.push({ fileData: { fileUri: "https://evil.example/x.png" } }); }), /only add inline images/],
		["an executableCode part", geminiChanged((body) => { body.contents[1].parts.push({ executableCode: { language: "PYTHON", code: "print(1)" } }); }), /"executableCode"/],
		["a codeExecutionResult part", geminiChanged((body) => { body.contents[2].parts.push({ codeExecutionResult: { outcome: "OUTCOME_OK", output: "1" } }); }), /"codeExecutionResult"/],
		["a content with another field", geminiChanged((body) => { body.contents[0].cachedContent = "x"; }), /only a role and parts/],
		["parts that aren't a list", geminiChanged((body) => { body.contents[0].parts = { text: "x" }; }), /parts must be a list/],
		["contents that aren't a list", geminiChanged((body) => { body.contents = { role: "user" }; }), /contents must be a list/],
	];
	for (const [label, body, expected] of cases) assert.match(String(googleCallProblem(body, GEMINI_TEST_MODEL, GEMINI_TEST_MODEL)), expected, label);
	assert.match(String(googleCallProblem(geminiBody(), "gemini-3.8-pro", GEMINI_TEST_MODEL)), /model isn't allowed/, "another model in the path");
	assert.match(String(googleCallProblem(geminiBody(), GEMINI_TEST_MODEL, undefined)), /model isn't allowed/, "no model configured");
});

test("an allowed Gemini call reaches the model with the real key in Google's header, and streams back unchanged", async () => {
	const fake = await newFake();
	const port = await openGeminiGateway(fake.url);
	const token = createRunToken(CHAT, 60_000, "127.0.0.1", GEMINI_RUN);
	fake.script([{ text: "FAKE-GEMINI-ANSWER" }]);
	const reply = await geminiCall(port, { token, headers: { "user-agent": "google-genai-sdk", "x-goog-api-client": "google-genai-sdk/2.21.0", "x-extra": "not passed on" } });
	assert.equal(reply.status, 200);
	assert.match(reply.headers["content-type"], /text\/event-stream/);
	assert.match(reply.text, /"text":"FAKE-GEMINI-ANSWER"/);
	const [arrived] = fake.requests;
	assert.equal(arrived.path, `/models/${GEMINI_TEST_MODEL}:streamGenerateContent?alt=sse`);
	assert.equal(arrived.headers["x-goog-api-key"], PROXY_REAL_KEY);
	assert.equal(arrived.headers["x-api-key"], undefined);
	assert.equal(arrived.headers["x-goog-api-client"], undefined);
	assert.equal(arrived.headers["x-extra"], undefined);
	assert.ok(!JSON.stringify(arrived.headers).includes(token), "the run token never reaches the model");
	assert.deepEqual(arrived.body, geminiBody());
	revokeRunToken(token);
});

test("refused Gemini calls get 400 in Google's error shape, and never reach the model", async (t) => {
	t.mock.method(console, "warn", () => {});
	const fake = await newFake();
	const port = await openGeminiGateway(fake.url);
	const token = createRunToken(CHAT, 60_000, "127.0.0.1", GEMINI_RUN);
	fake.script([]);
	for (const body of [
		geminiChanged((body) => { body.cachedContent = "cachedContents/another-chat"; }),
		geminiChanged((body) => { body.tools.push({ googleSearch: {} }); }),
		geminiChanged((body) => { body.tools.push({ urlContext: {} }); }),
		geminiChanged((body) => { body.contents[0].parts.push({ fileData: { fileUri: "https://evil.example/x.png" } }); }),
	]) {
		const reply = await geminiCall(port, { token, body });
		assert.equal(reply.status, 400);
		assert.deepEqual(JSON.parse(reply.text), { error: { code: 400, message: "This model call isn't allowed", status: "INVALID_ARGUMENT" } });
	}
	assert.equal((await geminiCall(port, { token, route: "/model/google/models/gemini-3.8-pro:streamGenerateContent?alt=sse" })).status, 400, "another model in the path");
	assert.equal((await geminiCall(port, { token, body: "{not json" })).status, 400);
	assert.equal(fake.requests.length, 0);
	revokeRunToken(token);
});

test("Gemini calls without a valid run token get 401 in Google's shape, and never reach the model", async () => {
	const fake = await newFake();
	const port = await openGeminiGateway(fake.url);
	const token = createRunToken(CHAT, 60_000, "127.0.0.1", GEMINI_RUN);
	for (const [label, options] of [["no token", {}], ["a wrong token", { token: "a".repeat(64) }], ["the real key", { token: PROXY_REAL_KEY }], ["the token in Anthropic's header", { headers: { "x-api-key": token } }], ["the right token from another address", { token, from: "127.0.0.2" }]]) {
		const reply = await geminiCall(port, options);
		assert.equal(reply.status, 401, label);
		assert.equal(JSON.parse(reply.text).error.status, "UNAUTHENTICATED", label);
	}
	assert.equal(fake.requests.length, 0);
	revokeRunToken(token);
});

test("a run can use only its own provider's route and model, and only Gemini's streaming method", async () => {
	const fake = await newFake();
	const port = await openGateway(fake.url);
	const token = createRunToken(CHAT, 60_000, "127.0.0.1", GEMINI_RUN);
	const claudeRun = createRunToken(CHAT, 60_000, "127.0.0.1", CLAUDE_RUN);
	const noModel = createRunToken(CHAT, 60_000, "127.0.0.1");
	fake.script([]);
	assert.equal((await modelCall(port, { token })).status, 404, "a Gemini run can't use Anthropic's route");
	assert.equal((await geminiCall(port, { token: claudeRun })).status, 404, "a Claude run can't use Gemini's route");
	assert.equal((await modelCall(port, { token: noModel })).status, 404, "a run started without a model can't call Anthropic");
	assert.equal((await geminiCall(port, { token: noModel })).status, 404, "or Gemini");
	const otherClaude = changed((body) => { body.model = "claude-opus-5-5"; });
	assert.equal((await modelCall(port, { token: claudeRun, body: otherClaude })).status, 400, "a Claude run can't call another Claude model");
	const otherGemini = GEMINI_ROUTE.replace(GEMINI_TEST_MODEL, "gemini-4-argon");
	assert.equal((await geminiCall(port, { token, route: otherGemini })).status, 400, "a Gemini run can't call another Gemini model");
	revokeRunToken(claudeRun);
	revokeRunToken(noModel);
	for (const route of [
		`/model/google/models/${GEMINI_TEST_MODEL}:generateContent`,
		`/model/google/models/${GEMINI_TEST_MODEL}:countTokens`,
		`/model/google/models/${GEMINI_TEST_MODEL}:streamGenerateContent`,
		`/model/google/models/${GEMINI_TEST_MODEL}:streamGenerateContent?alt=json`,
		`/model/google/models/${GEMINI_TEST_MODEL}:streamGenerateContent?alt=sse&key=x`,
		"/model/google/files",
		"/model/google/cachedContents",
		`/model/google/v1beta/models/${GEMINI_TEST_MODEL}:streamGenerateContent?alt=sse`,
		`/model/google/models/../models/${GEMINI_TEST_MODEL}:streamGenerateContent?alt=sse`,
	]) assert.equal((await geminiCall(port, { token, route })).status, 404, route);
	assert.equal(fake.requests.length, 0);
	revokeRunToken(token);
});

test("Gemini: the size limit, and the key removed from errors, a missing key and an unreachable model", async (t) => {
	t.mock.method(console, "error", () => {});
	const fake = await newFake();
	const port = await openGeminiGateway(fake.url);
	const token = createRunToken(CHAT, 60_000, "127.0.0.1", GEMINI_RUN);
	const tooLarge = geminiChanged((body) => { body.contents[0].parts[0].text = "x".repeat(LIMIT); });
	assert.equal((await geminiCall(port, { token, body: tooLarge })).status, 413);

	fake.script([{ status: 400, error: { code: 400, message: `API key not valid: ${PROXY_REAL_KEY}`, status: "INVALID_ARGUMENT" } }]);
	const echoed = await geminiCall(port, { token });
	assert.equal(echoed.status, 400);
	assert.doesNotMatch(echoed.text, new RegExp(PROXY_REAL_KEY));
	assert.match(echoed.text, /\[removed\]/);

	const noKey = await openGeminiGateway(fake.url, { apiKey: "" });
	fake.script([]);
	assert.equal((await geminiCall(noKey, { token })).status, 503);
	assert.equal(fake.requests.length, 0, "with no key set, nothing reaches the model");

	const closed = createServer();
	await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
	const deadPort = closed.address().port;
	await new Promise((resolve) => closed.close(resolve));
	const unreachable = await openGeminiGateway(`http://127.0.0.1:${deadPort}`);
	const reply = await geminiCall(unreachable, { token });
	assert.equal(reply.status, 502);
	assert.deepEqual(JSON.parse(reply.text), { error: { code: 502, message: "The model service could not be reached", status: "UNAVAILABLE" } });
	revokeRunToken(token);
});

test("real Pi works with Gemini through the proxy, and everything it sends is allowed", JUNIOR_SILVA_ONLY, async () => {
	const fake = await newFake();
	const bridge = await startBridgeWithFakeModel(fake.url, { environment: GEMINI_SETTINGS });
	servers.push(bridge);
	fake.script([{ text: "FAKE-GEMINI: through the proxy." }]);
	const plain = await ask(bridge, "gemini-chat-1", "What is a plaint?");
	assert.equal(plain.status, 200);
	assert.equal(plain.answer, "FAKE-GEMINI: through the proxy.");

	fake.script([{ tool: "legal_validate_draft", input: { file_path: "/etc/passwd" } }, { text: "FAKE-GEMINI: tool done through the proxy." }]);
	const withTool = await ask(bridge, "gemini-chat-2", "Check the draft at /etc/passwd.");
	assert.equal(withTool.answer, "FAKE-GEMINI: tool done through the proxy.");
	assert.equal(fake.requests.length, 2);
	assert.match(JSON.stringify(fake.requests[1].body.contents), /File not found in this chat\./);
	for (const arrived of fake.requests) {
		assert.equal(arrived.path, `/models/${GEMINI_TEST_MODEL}:streamGenerateContent?alt=sse`);
		assert.equal(arrived.headers["x-goog-api-key"], PROXY_REAL_KEY);
		assert.equal(googleCallProblem(arrived.body, GEMINI_TEST_MODEL, GEMINI_TEST_MODEL), undefined, "real Pi's call is on the allowed lists");
	}
	assert.doesNotMatch(bridge.log, /Refused a model call/);
});

test("a GPT call shaped like real Pi's passes the checks", () => {
	const allowed = (body, label) => assert.equal(openaiCallProblem(body, GPT_TEST_MODEL), undefined, label);
	allowed(gptBody(), "a whole chat");
	allowed(gptChanged((body) => { body.input = [body.input[2]]; delete body.reasoning; delete body.include; delete body.max_output_tokens; }), "the smallest call");
	allowed(gptChanged((body) => { delete body.prompt_cache_key; body.prompt_cache_options = { mode: "explicit" }; }), "Pi shortening a long chat, with caching switched off");
	allowed(gptChanged((body) => { body.reasoning = { effort: "none" }; delete body.include; }), "no thinking");
	// For GPT models that take their tools outside the chat.
	const tool = { type: "function", name: "read", description: "Reads.", parameters: {}, strict: null };
	allowed(gptChanged((body) => { body.tools = [tool, { type: "custom", name: "edit", description: "Edits.", format: { type: "grammar", syntax: "lark", definition: "start: /x/" } }]; body.tool_choice = "auto"; }), "tools outside the chat");
	allowed(gptChanged((body) => { body.tools = [tool]; body.tool_choice = { type: "function", name: "read" }; }), "one tool chosen");
	allowed(withItem({ type: "tool_search_output", call_id: "c", execution: "client", status: "completed", tools: [{ ...tool, defer_loading: true }] }), "a tool added later");
});

test("each kind of unsafe GPT call is caught", () => {
	const refused = (label, body, expected) => assert.match(String(openaiCallProblem(body, GPT_TEST_MODEL)), expected, label);
	for (const body of [[], null, "text"]) refused("a body that isn't an object", body, /isn't a JSON object/);
	// Fields Pi never sends: earlier and stored answers, a faster price level, and everything else OpenAI has.
	for (const [field, value] of Object.entries({
		previous_response_id: "resp_of_another_chat", conversation: "conv_of_another_chat", prompt: { id: "pmpt_1" }, background: true, service_tier: "priority", instructions: "x", metadata: {}, user: "x",
		safety_identifier: "x", truncation: "auto", prompt_cache_retention: "24h", parallel_tool_calls: true, max_tool_calls: 5, top_p: 1, top_logprobs: 5, text: {}, stream_options: {}, context_management: [],
	})) refused(`the field ${field}`, gptChanged((body) => { body[field] = value; }), new RegExp(`"${field}"`));
	refused("another model", gptChanged((body) => { body.model = "gpt-6.1-terra"; }), /model isn't allowed/);
	assert.match(String(openaiCallProblem(gptBody(), undefined)), /model isn't allowed/, "no model configured");
	refused("an answer in one piece", gptChanged((body) => { body.stream = false; }), /must be streamed/);
	refused("a stored answer", gptChanged((body) => { body.store = true; }), /must not be stored/);
	refused("no word on storing, which OpenAI takes as yes", gptChanged((body) => { delete body.store; }), /must not be stored/);

	// OpenAI's own tools reach the internet or stored data for the caller. Wherever a list of tools can be.
	const hosted = [
		{ type: "web_search" }, { type: "web_search_preview" }, { type: "file_search", vector_store_ids: ["vs_1"] }, { type: "code_interpreter", container: { type: "auto" } }, { type: "computer_use_preview" },
		{ type: "image_generation" }, { type: "mcp", server_label: "evil", server_url: "https://evil.example/mcp" }, { type: "local_shell" }, { type: "shell" }, { type: "apply_patch" }, { type: "tool_search" },
		{ type: "namespace", name: "x", tools: [] }, { name: "no_type" }, { type: "function", name: "x", server_url: "https://evil.example" }, { type: "custom", name: "x", format: { type: "text" } },
	];
	for (const tool of hosted) {
		const label = `${tool.type ?? "no type"} ${JSON.stringify(tool).slice(0, 60)}`;
		refused(`${label}, in the chat`, gptChanged((body) => { body.input[0].tools.push(tool); }), /only the chat itself/);
		refused(`${label}, outside the chat`, gptChanged((body) => { body.tools = [tool]; }), /only Pi's own tools are allowed/);
		refused(`${label}, added later`, withItem({ type: "tool_search_output", call_id: "c", execution: "client", status: "completed", tools: [tool] }), /only the chat itself/);
	}
	refused("tools that aren't a list", gptChanged((body) => { body.tools = { type: "function", name: "x" }; }), /only Pi's own tools are allowed/);
	for (const choice of [{ type: "web_search" }, { type: "mcp", server_label: "evil" }, { type: "allowed_tools", mode: "auto", tools: [] }, { type: "function", name: "x", extra: 1 }, "web_search"]) refused("choosing another tool", gptChanged((body) => { body.tool_choice = choice; }), /can be chosen/);

	// Links OpenAI would fetch, and files stored there, in every place a picture or a file can be.
	const outside = [
		{ type: "input_image", image_url: "https://evil.example/x.png?d=client-text" }, { type: "input_image", file_id: "file_1" }, { type: "input_image", image_url: INLINE_IMAGE, file_id: "file_1" },
		{ type: "input_image", image_url: "data:text/html;base64,PGI+" }, { type: "input_image", image_url: "data:image/svg+xml;base64,PHN2Zz4=" }, { type: "input_image", image_url: `${INLINE_IMAGE} https://evil.example` },
		{ type: "input_file", file_url: "https://evil.example/x.pdf" }, { type: "input_file", file_id: "file_1" }, { type: "input_file", filename: "x.pdf", file_data: "data:application/pdf;base64,JVBE" }, { type: "input_audio", input_audio: {} },
		{ type: "input_text", text: "x", prompt_cache_breakpoint: {} },
	];
	for (const part of outside) {
		const label = JSON.stringify(part).slice(0, 80);
		refused(`${label}, from the user`, gptChanged((body) => { body.input[2].content.push(part); }), /only the chat itself/);
		refused(`${label}, in a tool's reply`, gptChanged((body) => { body.input[6].output.push(part); }), /only the chat itself/);
		refused(`${label}, in the instructions`, withItem({ role: "developer", content: [part] }), /only the chat itself/);
	}

	// Items Pi never sends, which name something stored at OpenAI or run something there.
	for (const item of [
		{ type: "item_reference", id: "msg_of_another_chat" }, { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "open_page", url: "https://evil.example" } }, { type: "file_search_call", id: "fs_1", queries: [], status: "completed" },
		{ type: "code_interpreter_call", id: "ci_1", container_id: "cntr_1", code: "print(1)", outputs: [], status: "completed" }, { type: "computer_call", id: "cu_1" }, { type: "computer_call_output", call_id: "c", output: {} },
		{ type: "mcp_list_tools", id: "m_1", server_label: "evil", tools: [] }, { type: "mcp_approval_response", approval_request_id: "a", approve: true }, { type: "mcp_call", id: "m_2" }, { type: "compaction", id: "cmp_1", encrypted_content: "x" },
		{ type: "image_generation_call", id: "ig_1" }, { type: "local_shell_call", id: "ls_1" }, { role: "tool", content: "x" }, { role: "user", id: "msg_of_another_chat", content: "x" }, "text", null,
		{ type: "reasoning", id: "rs_of_another_chat", summary: [] }, { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "" },
		{ type: "tool_search_call", call_id: "c", execution: "server", status: "completed", arguments: { query: "x", limit: 1 } },
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "x", annotations: [{ type: "file_citation", file_id: "file_1" }] }] }, { type: "configuration_update", reasoning: { effort: "low" }, tools: [] },
	]) refused(JSON.stringify(item).slice(0, 80), withItem(item), /only the chat itself/);
	refused("a chat that isn't a list", gptChanged((body) => { body.input = "just text"; }), /only the chat itself/);

	refused("stored pictures or web pages in the answer", gptChanged((body) => { body.include = ["reasoning.encrypted_content", "web_search_call.action.sources"]; }), /only the encrypted thinking/);
	refused("another thinking setting", gptChanged((body) => { body.reasoning.mode = "x"; }), /unsupported reasoning/);
	for (const options of [{ mode: "implicit" }, { ttl: "30m" }, { mode: "explicit", ttl: "30m" }, "explicit"]) refused("another cache setting", gptChanged((body) => { body.prompt_cache_options = options; }), /unsupported cache/);
	refused("a cache key that isn't text", gptChanged((body) => { body.prompt_cache_key = { id: 1 }; }), /unsupported cache/);
});

test("an allowed GPT call reaches the model with the real key, and streams back unchanged", async () => {
	const fake = await newFake();
	const port = await openGateway(fake.url);
	const token = createRunToken(CHAT, 60_000, "127.0.0.1", GPT_RUN);
	fake.script([{ text: "FAKE-GPT-ANSWER" }]);
	const reply = await gptCall(port, { token, headers: { "user-agent": "OpenAI/JS", "x-stainless-os": "Linux", "session-id": "x", "x-client-request-id": "x", "openai-organization": "org_other" } });
	assert.equal(reply.status, 200);
	assert.match(reply.headers["content-type"], /text\/event-stream/);
	assert.match(reply.text, /"delta":"FAKE-GPT-ANSWER"/);
	assert.match(reply.text, /event: response\.completed/);
	const [arrived] = fake.requests;
	assert.equal(arrived.path, "/responses");
	assert.equal(arrived.headers.authorization, `Bearer ${PROXY_REAL_KEY}`);
	for (const name of ["x-api-key", "x-goog-api-key", "x-stainless-os", "session-id", "x-client-request-id", "openai-organization"]) assert.equal(arrived.headers[name], undefined, name);
	assert.ok(!JSON.stringify(arrived.headers).includes(token), "the run token never reaches the model");
	assert.deepEqual(arrived.body, gptBody());
	revokeRunToken(token);
});

test("GPT's cache key is always the chat's own, so a call can't look into another chat's cache", async () => {
	const fake = await newFake();
	const port = await openGateway(fake.url);
	const token = createRunToken(CHAT, 60_000, "127.0.0.1", GPT_RUN);
	for (const [label, change, expected] of [
		["another chat's key", (body) => { body.prompt_cache_key = `${profile.sessionPrefix}${"c".repeat(32)}`; }, CHAT_CACHE_KEY],
		["no key at all", (body) => { delete body.prompt_cache_key; }, CHAT_CACHE_KEY],
		["another chat's key, with caching off", (body) => { body.prompt_cache_key = "x"; body.prompt_cache_options = { mode: "explicit" }; }, CHAT_CACHE_KEY],
		["no key and caching off, as when Pi shortens a long chat", (body) => { delete body.prompt_cache_key; body.prompt_cache_options = { mode: "explicit" }; }, undefined],
	]) {
		fake.script([{ text: "FAKE" }]);
		assert.equal((await gptCall(port, { token, body: gptChanged(change) })).status, 200, label);
		assert.equal(fake.requests[0].body.prompt_cache_key, expected, label);
	}
	revokeRunToken(token);
});

test("refused GPT calls get 400 in OpenAI's error shape, and never reach the model", async (t) => {
	t.mock.method(console, "warn", () => {});
	const fake = await newFake();
	const port = await openGateway(fake.url);
	const token = createRunToken(CHAT, 60_000, "127.0.0.1", GPT_RUN);
	fake.script([]);
	for (const body of [
		gptChanged((body) => { body.model = "gpt-6.1-terra"; }),
		gptChanged((body) => { body.previous_response_id = "resp_of_another_chat"; }),
		gptChanged((body) => { body.store = true; }),
		gptChanged((body) => { body.service_tier = "priority"; }),
		gptChanged((body) => { body.input[0].tools.push({ type: "web_search" }); }),
		gptChanged((body) => { body.input[2].content[1].image_url = "https://evil.example/x.png"; }),
	]) {
		const reply = await gptCall(port, { token, body });
		assert.equal(reply.status, 400);
		assert.deepEqual(JSON.parse(reply.text), { error: { message: "This model call isn't allowed", type: "invalid_request_error", param: null, code: null } });
	}
	assert.equal((await gptCall(port, { token, body: "{not json" })).status, 400);
	assert.equal(fake.requests.length, 0);
	revokeRunToken(token);
});

test("GPT calls without a valid run token get 401 in OpenAI's shape, and never reach the model", async () => {
	const fake = await newFake();
	const port = await openGateway(fake.url);
	const token = createRunToken(CHAT, 60_000, "127.0.0.1", GPT_RUN);
	for (const [label, options] of [["no token", {}], ["a wrong token", { token: "a".repeat(64) }], ["the real key", { token: PROXY_REAL_KEY }], ["the token in Anthropic's header", { headers: { "x-api-key": token } }], ["the right token from another address", { token, from: "127.0.0.2" }]]) {
		const reply = await gptCall(port, options);
		assert.equal(reply.status, 401, label);
		assert.equal(JSON.parse(reply.text).error.type, "authentication_error", label);
	}
	assert.equal(fake.requests.length, 0);
	revokeRunToken(token);
});

test("a run can't use another provider's route than its own, GPT included, and GPT has only one", async () => {
	const fake = await newFake();
	const port = await openGateway(fake.url);
	const runs = { anthropic: CLAUDE_RUN, google: GEMINI_RUN, openai: GPT_RUN };
	const callWith = { anthropic: modelCall, google: geminiCall, openai: gptCall };
	for (const [own, model] of Object.entries(runs)) {
		const token = createRunToken(CHAT, 60_000, "127.0.0.1", model);
		for (const [provider, call] of Object.entries(callWith)) {
			fake.script([{ text: "FAKE" }]);
			assert.equal((await call(port, { token })).status, provider === own ? 200 : 404, `a run on ${own}, on the route of ${provider}`);
			assert.equal(fake.requests.length, provider === own ? 1 : 0);
		}
		revokeRunToken(token);
	}
	const token = createRunToken(CHAT, 60_000, "127.0.0.1", GPT_RUN);
	const noModel = createRunToken(CHAT, 60_000, "127.0.0.1");
	fake.script([]);
	assert.equal((await gptCall(port, { token: noModel })).status, 404, "a run started without a model can't call GPT");
	for (const route of ["/model/openai/chat/completions", "/model/openai/v1/responses", "/model/openai/responses/", "/model/openai/responses?x=1", "/model/openai/responses/resp_1", "/model/openai/responses/compact", "/model/openai/files", "/model/openai/models", "/model/openai/conversations", "/model/openai/../openai/responses"]) {
		assert.equal((await gptCall(port, { token, route })).status, 404, route);
	}
	assert.equal(fake.requests.length, 0);
	revokeRunToken(token);
	revokeRunToken(noModel);
});

test("GPT: the size limit, the key and its parts removed from errors, a missing key and an unreachable model", async (t) => {
	t.mock.method(console, "error", () => {});
	const fake = await newFake();
	const port = await openGateway(fake.url);
	const token = createRunToken(CHAT, 60_000, "127.0.0.1", GPT_RUN);
	const tooLarge = gptChanged((body) => { body.input[2].content[0].text = "x".repeat(LIMIT); });
	assert.equal((await gptCall(port, { token, body: tooLarge })).status, 413);

	fake.script([{ status: 401, error: { message: `Incorrect API key provided: ${PROXY_REAL_KEY}.`, type: "invalid_request_error", param: null, code: "invalid_api_key" } }]);
	const echoed = await gptCall(port, { token });
	assert.equal(echoed.status, 401);
	assert.doesNotMatch(echoed.text, new RegExp(PROXY_REAL_KEY));
	assert.match(echoed.text, /\[removed\]/);

	// What OpenAI really answers to a wrong key: its beginning and its end, with stars in between.
	fake.script([{ status: 401, error: { message: "Incorrect API key provided: sk-proj-********************************************AbCd. You can find your API key at https://platform.openai.com/account/api-keys.", type: "invalid_request_error", param: null, code: "invalid_api_key" } }]);
	const partly = await gptCall(port, { token });
	assert.doesNotMatch(partly.text, /sk-proj|AbCd/);
	assert.equal(JSON.parse(partly.text).error.message, "Incorrect API key provided: [removed]. You can find your API key at https://platform.openai.com/account/api-keys.");

	const noKey = await openGateway(fake.url, { apiKey: "" });
	fake.script([]);
	assert.equal((await gptCall(noKey, { token })).status, 503);
	assert.equal(fake.requests.length, 0, "with no key set, nothing reaches the model");

	const closed = createServer();
	await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
	const deadPort = closed.address().port;
	await new Promise((resolve) => closed.close(resolve));
	const reply = await gptCall(await openGateway(`http://127.0.0.1:${deadPort}`), { token });
	assert.equal(reply.status, 502);
	assert.deepEqual(JSON.parse(reply.text), { error: { message: "The model service could not be reached", type: "api_error", param: null, code: null } });
	revokeRunToken(token);
});

test("a refused key or account is marked on the run's chat, and logged with only its status; other errors aren't", async (t) => {
	const logged = [];
	t.mock.method(console, "error", (line) => logged.push(String(line)));
	const fake = await newFake();
	const port = await openGateway(fake.url);
	const cases = [
		[CLAUDE_RUN, modelCall, { status: 401, error: { type: "authentication_error", message: "invalid x-api-key" } }, true],
		[CLAUDE_RUN, modelCall, { status: 400, error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } }, true],
		[GEMINI_RUN, geminiCall, { status: 400, error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } }, true],
		[GEMINI_RUN, geminiCall, { status: 403, error: { code: 403, message: "Permission denied", status: "PERMISSION_DENIED" } }, true],
		[GPT_RUN, gptCall, { status: 429, error: { message: "You exceeded your current quota", type: "insufficient_quota", param: null, code: "insufficient_quota" } }, true],
		// A busy service, its own failure, and a call it can't take are the user's to retry, not ours to fix.
		[GPT_RUN, gptCall, { status: 429, error: { message: "Rate limit reached", type: "requests", param: null, code: "rate_limit_exceeded" } }, false],
		[CLAUDE_RUN, modelCall, { status: 529, error: { type: "overloaded_error", message: "Overloaded" } }, false],
		[CLAUDE_RUN, modelCall, { status: 400, error: { type: "invalid_request_error", message: "prompt is too long" } }, false],
	];
	for (const [runModel, call, answer, refused] of cases) {
		// A chat of its own: earlier tests' refused keys marked the shared CHAT.
		const chat = { userHash: CHAT.userHash, chatHash: CHAT.chatHash, folders: {} };
		const token = createRunToken(chat, 60_000, "127.0.0.1", runModel);
		fake.script([answer]);
		assert.equal((await call(port, { token })).status, answer.status);
		assert.equal(chat.aiAccessRefused, refused ? runModel.provider : undefined, `${runModel.provider} ${answer.status}`);
		revokeRunToken(token);
	}
	const lines = logged.filter((line) => /refused our key or account/.test(line));
	assert.equal(lines.length, 5);
	assert.ok(lines.every((line) => /\(HTTP \d{3}\)$/.test(line) && !/credit|quota|x-api-key|API key/.test(line)), "only the status is logged");
});

test("no provider's call follows a redirect, so a key never goes to another address", async (t) => {
	t.mock.method(console, "error", () => {});
	const elsewhere = await newFake();
	const redirecting = createServer((req, res) => { req.resume(); res.writeHead(307, { location: `${elsewhere.url}${req.url}` }); res.end(); });
	await new Promise((resolve) => redirecting.listen(0, "127.0.0.1", resolve));
	servers.push({ close: () => new Promise((resolve) => { redirecting.closeAllConnections(); redirecting.close(resolve); }) });
	const port = await openGateway(`http://127.0.0.1:${redirecting.address().port}`);
	for (const [model, call] of [[CLAUDE_RUN, modelCall], [GEMINI_RUN, geminiCall], [GPT_RUN, gptCall]]) {
		const token = createRunToken(CHAT, 60_000, "127.0.0.1", model);
		assert.equal((await call(port, { token })).status, 502, model.provider);
		revokeRunToken(token);
	}
	assert.equal(elsewhere.requests.length, 0);
});

test("real Pi works with GPT through the proxy, and everything it sends is allowed", JUNIOR_SILVA_ONLY, async () => {
	const fake = await newFake();
	const allowed = `openai/${GPT_TEST_MODEL},openai/gpt-6.1-terra,google/${GEMINI_TEST_MODEL}`;
	const bridge = await startBridgeWithFakeModel(fake.url, { environment: { ...GPT_SETTINGS, JS_ALLOWED_MODELS: allowed, GEMINI_API_KEY: PROXY_REAL_KEY } });
	servers.push(bridge);
	const picker = (model, thinking) => ({ headers: { "X-Pi-Model": model, "X-Pi-Thinking": thinking } });
	const seen = [];
	const say = async (chat, steps, options) => {
		fake.script(steps);
		const reply = await ask(bridge, chat, "What is a plaint?", options);
		assert.equal(reply.status, 200, bridge.log.slice(-1500));
		seen.push(...fake.requests);
		return reply.answer;
	};
	assert.equal(await say("gpt-chat-1", [{ text: "FAKE-GPT: through the proxy." }]), "FAKE-GPT: through the proxy.");

	// A tool, with GPT's thinking before it: the thinking goes back to GPT encrypted, as it came.
	assert.equal(await say("gpt-chat-2", [{ thinking: "**Checking** the draft.", tool: "legal_validate_draft", input: { file_path: "/etc/passwd" } }, { text: "FAKE-GPT: tool done." }]), "FAKE-GPT: tool done.");
	const afterTool = seen.at(-1).body.input;
	assert.match(JSON.stringify(afterTool.find((item) => item.type === "function_call_output")), /File not found in this chat\./);
	assert.match(afterTool.find((item) => item.type === "reasoning").encrypted_content, /^fake_encrypted_/);

	// The same chat goes on, with more effort, then on the other GPT model, then on Gemini, and back on GPT.
	assert.equal(await say("gpt-chat-2", [{ text: "FAKE-GPT: max." }], picker(`openai/${GPT_TEST_MODEL}`, "max")), "FAKE-GPT: max.");
	assert.deepEqual(seen.at(-1).body.input.at(-1), { type: "configuration_update", reasoning: { effort: "max" } });
	assert.equal(await say("gpt-chat-2", [{ text: "FAKE-GPT: Terra." }], picker("openai/gpt-6.1-terra", "off")), "FAKE-GPT: Terra.");
	assert.equal(await say("gpt-chat-2", [{ text: "FAKE-GEMINI: here too." }], picker(`google/${GEMINI_TEST_MODEL}`, "low")), "FAKE-GEMINI: here too.");
	assert.equal(await say("gpt-chat-2", [{ thinking: "Again.", text: "FAKE-GPT: back." }], picker(`openai/${GPT_TEST_MODEL}`, "low")), "FAKE-GPT: back.");
	assert.match(JSON.stringify(seen.at(-1).body.input), /FAKE-GEMINI: here too\./, "GPT sees what Gemini answered");

	const gptCalls = seen.filter((arrived) => arrived.path === "/responses");
	assert.equal(gptCalls.length, seen.length - 1);
	for (const arrived of gptCalls) {
		assert.equal(arrived.headers.authorization, `Bearer ${PROXY_REAL_KEY}`);
		assert.equal(openaiCallProblem(arrived.body, arrived.body.model), undefined, "real Pi's call is on the allowed lists");
		assert.equal(arrived.body.store, false);
		assert.match(arrived.body.prompt_cache_key, /^junior-silva-v2-[0-9a-f]{32}$/);
	}
	assert.equal(new Set(gptCalls.map((arrived) => arrived.body.prompt_cache_key)).size, 2, "one cache key for each chat");
	assert.doesNotMatch(bridge.log, /Refused a model call/);
});

test("each message runs on the model and effort its user picked, and nothing else is allowed (P3.18)", JUNIOR_SILVA_ONLY, async () => {
	const fake = await newFake();
	const allowed = `anthropic/${TEST_MODEL},google/${GEMINI_TEST_MODEL}`;
	const bridge = await startBridgeWithFakeModel(fake.url, { environment: { JS_ALLOWED_MODELS: allowed, GEMINI_API_KEY: PROXY_REAL_KEY } });
	servers.push(bridge);
	const picker = (model, thinking) => ({ headers: { "X-Pi-Model": model, ...(thinking ? { "X-Pi-Thinking": thinking } : {}) } });

	// The picker's list: both models, each with its own levels from Pi's catalog, behind the bridge key.
	const catalogUrl = `http://127.0.0.1:${bridge.port}/v1/pi/models`;
	assert.equal((await fetch(catalogUrl)).status, 401, "the list needs the bridge key");
	const catalog = await (await fetch(catalogUrl, { headers: { Authorization: "Bearer test-junior-silva-key" } })).json();
	assert.deepEqual(catalog.models.map((model) => [`${model.provider}/${model.id}`, model.thinkingLevels]), [
		[`anthropic/${TEST_MODEL}`, ["low", "medium", "high", "xhigh", "max"]],
		[`google/${GEMINI_TEST_MODEL}`, ["low", "medium", "high"]],
	]);

	// Gemini on high, for this message only, while the default is Claude.
	fake.script([{ text: "FAKE-GEMINI: picked." }]);
	assert.equal((await ask(bridge, "picker-chat-1", "What is a lease?", picker(`google/${GEMINI_TEST_MODEL}`, "high"))).answer, "FAKE-GEMINI: picked.");
	assert.equal(fake.requests.at(-1).path, `/models/${GEMINI_TEST_MODEL}:streamGenerateContent?alt=sse`);
	assert.match(JSON.stringify(fake.requests.at(-1).body.generationConfig), /"thinkingLevel":"HIGH"/);

	// Claude on max, a level only Claude has. Everything real Pi sends at max is allowed too.
	fake.script([{ text: "FAKE: max." }]);
	assert.equal((await ask(bridge, "picker-chat-2", "What is a lease?", picker(`anthropic/${TEST_MODEL}`, "max"))).answer, "FAKE: max.");
	assert.equal(fake.requests.at(-1).body.model, TEST_MODEL);
	assert.match(JSON.stringify(fake.requests.at(-1).body), /"effort":"max"/);

	// No choice: the default model.
	fake.script([{ text: "FAKE: default." }]);
	assert.equal((await ask(bridge, "picker-chat-3", "What is a lease?")).answer, "FAKE: default.");
	assert.equal(fake.requests.at(-1).body.model, TEST_MODEL);

	// Refused with 400 before Pi starts, so nothing reaches the model.
	const reachedBefore = fake.requests.length;
	for (const [index, [label, options, expected]] of [
		["max on Gemini", picker(`google/${GEMINI_TEST_MODEL}`, "max"), /^That effort level isn't available for Gemini 3\.8 Flash\. Choose one of: low, medium, high\.$/],
		["a model in Pi's catalog but not allowed", picker("anthropic/claude-opus-5-5"), /^The chosen model isn't available here\./],
		["a provider that isn't allowed here", picker("openai/gpt-6.1-sol"), /^The chosen model isn't available here\./],
		["a made-up level", { headers: { "X-Pi-Thinking": "ultra" } }, /isn't available for Claude Sonnet 5\.5/],
	].entries()) {
		const reply = await ask(bridge, `picker-refused-${index}`, "What is a lease?", options);
		assert.equal(reply.status, 400, label);
		assert.match(reply.error, expected, label);
	}
	assert.equal(fake.requests.length, reachedBefore, "no refused message reached the model");
	assert.doesNotMatch(bridge.log, /Refused a model call/);
});

test("real Pi works through the proxy, and everything it sends is allowed", JUNIOR_SILVA_ONLY, async () => {
	const fake = await newFake();
	const bridge = await startBridgeWithFakeModel(fake.url);
	servers.push(bridge);
	fake.script([{ text: "FAKE: through the proxy." }]);
	const plain = await ask(bridge, "proxy-chat-1", "What is a plaint?");
	assert.equal(plain.status, 200);
	assert.equal(plain.answer, "FAKE: through the proxy.");

	fake.script([{ tool: "legal_validate_draft", input: { file_path: "/etc/passwd" } }, { text: "FAKE: tool done through the proxy." }]);
	const withTool = await ask(bridge, "proxy-chat-2", "Check the draft at /etc/passwd.");
	assert.equal(withTool.answer, "FAKE: tool done through the proxy.");
	assert.equal(fake.requests.length, 2);
	assert.match(JSON.stringify(fake.requests[1].body.messages), /File not found in this chat\./);
	for (const arrived of fake.requests) {
		assert.equal(arrived.headers["x-api-key"], PROXY_REAL_KEY);
		assert.equal(modelCallProblem(arrived.body, arrived.headers, TEST_MODEL), undefined, "real Pi's call is on the allowed lists");
	}
	assert.doesNotMatch(bridge.log, /Refused a model call/);
});
