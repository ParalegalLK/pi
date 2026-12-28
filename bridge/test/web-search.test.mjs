import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { searchPublicLegalSources } from "../services/web.mjs";

// A stand-in for Serper: it records what the bridge sends and answers with two results.
let server;
const received = [];

before(async () => {
	server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		received.push({ key: request.headers["x-api-key"], body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ organic: [
			{ title: "Prevention of Frauds Ordinance", link: "https://www.lawnet.gov.lk/prevention-of-frauds", snippet: "Section 2: no sale of land shall be of force unless notarially executed." },
			{ title: "Not a web link", link: "ftp://example.lk/file", snippet: "Dropped." },
		] }));
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
});

after(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
	received.length = 0;
	process.env.WEB_SEARCH_ENABLED = "true";
	process.env.WEB_SEARCH_API_KEY = "test-search-key";
	process.env.WEB_SEARCH_BASE_URL = `http://127.0.0.1:${server.address().port}/search`;
	delete process.env.WEB_SEARCH_COUNTRY;
});

test("searches from Sri Lanka by default, with the key and the result count", async () => {
	const result = await searchPublicLegalSources({ query: "Prevention of Frauds Ordinance section 2" });
	assert.deepEqual(received[0].body, { q: "Prevention of Frauds Ordinance section 2", gl: "lk", num: 6 });
	assert.equal(received[0].key, "test-search-key");
	assert.equal(result.sources.length, 1, "only http(s) results are kept");
	assert.match(result.answer, /\[Prevention of Frauds Ordinance\]\(https:\/\/www\.lawnet\.gov\.lk\/prevention-of-frauds\)/);
	assert.match(result.answer, /to read a result in full, call web_page_read with its URL/);
});

test("WEB_SEARCH_COUNTRY changes the country, and an invalid value is refused before any search", async () => {
	process.env.WEB_SEARCH_COUNTRY = "GB";
	await searchPublicLegalSources({ query: "unfair contract terms", max_results: 25 });
	assert.deepEqual(received[0].body, { q: "unfair contract terms", gl: "gb", num: 10 }, "lower-cased, and at most 10 results");
	process.env.WEB_SEARCH_COUNTRY = "Sri Lanka";
	await assert.rejects(searchPublicLegalSources({ query: "unfair contract terms" }), /WEB_SEARCH_COUNTRY must be a two-letter country code, such as lk/);
	assert.equal(received.length, 1, "nothing sent with a bad country");
});

test("personal identifiers are still refused before any search", async () => {
	await assert.rejects(searchPublicLegalSources({ query: "client 123456789V land deed" }), /Do not send personal identifiers/);
	assert.equal(received.length, 0);
});
