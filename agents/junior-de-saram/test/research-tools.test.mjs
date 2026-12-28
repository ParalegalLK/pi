import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, beforeEach, test } from "node:test";
import { firmResearch } from "../tools/firm-research.mjs";
import { publicWebSearch } from "../tools/public-web-search.mjs";

// A pretend research service. Each test says what it streams.
let reply = { status: 200, pieces: [] };
const asked = [];
const service = createServer(async (req, res) => {
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	asked.push({ url: req.url, key: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
	res.writeHead(reply.status, { "content-type": "text/event-stream" });
	for (const piece of reply.pieces) res.write(piece);
	res.end();
});
await new Promise((resolve) => service.listen(0, "127.0.0.1", resolve));
after(() => service.close());
const says = (content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

beforeEach(() => {
	asked.length = 0;
	process.env.DESARAM_RESEARCH_URL = `http://127.0.0.1:${service.address().port}/`;
	process.env.DESARAM_RESEARCH_KEY = "test-research-key";
	process.env.SERPER_API_KEY = "test-serper-key";
});

test("firm research returns the answer and its token counts, and never the service's own notes", async () => {
	// The split in the middle of a line is on purpose: a network can cut anywhere.
	const second = says("A lease[^1].");
	reply = { status: 200, pieces: [says("<think>Searching documents: client-42</think>"), second.slice(0, 25), second.slice(25), says("\n\n[^1]: [Act](https://docs.example/a)"), `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } })}\n\n`, "data: [DONE]\n\n"] };
	const lines = [];
	const result = await firmResearch({ question: "What is a lease?", context: "For a tenant." }, { onProgress: (line) => lines.push(line) });
	assert.equal(result.text, "A lease[^1].\n\n[^1]: [Act](https://docs.example/a)");
	assert.deepEqual(result.usage, { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 });
	assert.deepEqual(lines, ["Searching the firm’s legal sources and checking relevant documents…"], "a fixed line, without the note's words");
	assert.equal(asked[0].url, "/v1/chat/completions");
	assert.equal(asked[0].key, "Bearer test-research-key");
	assert.deepEqual(asked[0].body.messages, [{ role: "user", content: "For a tenant.\n\nWhat is a lease?" }]);
});

test("firm research says when the service fails, and never makes up an answer", async () => {
	reply = { status: 503, pieces: [] };
	await assert.rejects(firmResearch({ question: "x" }), /^Error: Service returned HTTP 503$/);
	reply = { status: 200, pieces: [says("Half an answer"), `data: ${JSON.stringify({ error: { message: "internal detail" } })}\n\n`] };
	await assert.rejects(firmResearch({ question: "x" }), /^Error: Service reported a streaming error$/);
	reply = { status: 200, pieces: [says("<think>only a note</think>")] };
	await assert.rejects(firmResearch({ question: "x" }), /^Error: Service returned no answer$/);
	delete process.env.DESARAM_RESEARCH_KEY;
	await assert.rejects(firmResearch({ question: "x" }), /^Error: Missing DESARAM_RESEARCH_KEY configuration$/);
});

test("public web search returns Google's results, and says when it fails", async (t) => {
	let call;
	let answer = () => Response.json({ organic: [{ title: "Gazette", link: "https://example.test/g", snippet: "Extract", date: "1 Dec 2026", position: 1, sitelinks: [] }], credits: 1 });
	t.mock.method(globalThis, "fetch", async (url, options) => { call = { url, ...options }; return answer(); });
	assert.deepEqual(await publicWebSearch({ query: "lease gazette" }), { results: [{ title: "Gazette", link: "https://example.test/g", snippet: "Extract", date: "1 Dec 2026" }] });
	assert.equal(call.url, "https://google.serper.dev/search");
	assert.equal(call.headers["X-API-KEY"], "test-serper-key");
	// From Sri Lanka unless WEB_SEARCH_COUNTRY says otherwise, as Junior Silva's search (O5.2).
	assert.deepEqual(JSON.parse(call.body), { q: "lease gazette", gl: "lk", num: 10 });
	process.env.WEB_SEARCH_COUNTRY = "IN";
	await publicWebSearch({ query: "lease gazette" });
	assert.equal(JSON.parse(call.body).gl, "in");
	process.env.WEB_SEARCH_COUNTRY = "lka";
	const before = call;
	await assert.rejects(publicWebSearch({ query: "x" }), /WEB_SEARCH_COUNTRY must be a two-letter country code/);
	assert.equal(call, before, "a wrong country is refused before any search");
	delete process.env.WEB_SEARCH_COUNTRY;
	await publicWebSearch({ query: "x", max_results: 3 });
	assert.equal(JSON.parse(call.body).num, 3);
	answer = () => Response.json({});
	assert.deepEqual(await publicWebSearch({ query: "x" }), { results: [] });
	answer = () => new Response("", { status: 429 });
	await assert.rejects(publicWebSearch({ query: "x" }), /^Error: Search returned HTTP 429$/);
	delete process.env.SERPER_API_KEY;
	await assert.rejects(publicWebSearch({ query: "x" }), /^Error: Missing SERPER_API_KEY configuration$/);
});
