// A chat request's body, read up to its limit (server/request-body.mjs).
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";

const { readJsonBody } = await import("../server/request-body.mjs");
const LIMIT = 200 * 1024;

// A request whose body arrives in 16 KB pieces, as a socket gives it.
function request(text) {
	const bytes = Buffer.from(text);
	const pieces = [];
	for (let offset = 0; offset < bytes.length; offset += 16 * 1024) pieces.push(bytes.subarray(offset, offset + 16 * 1024));
	return Readable.from(pieces);
}
const tooBig = (body) => readJsonBody(request(JSON.stringify(body)), LIMIT).then(() => assert.fail("not refused"), (error) => error);

test("a body within the limit is parsed, and an empty one is an empty object", async () => {
	assert.deepEqual(await readJsonBody(request(JSON.stringify({ stream: true, messages: [{ role: "user", content: "x".repeat(LIMIT - 100) }] })), LIMIT), { stream: true, messages: [{ role: "user", content: "x".repeat(LIMIT - 100) }] });
	assert.deepEqual(await readJsonBody(request(""), LIMIT), {});
});

test("a body over the limit is refused with 413, and says whether it asked for a stream, at its start or its end", async () => {
	const big = [{ role: "user", content: "x".repeat(LIMIT) }];
	for (const [body, streaming] of [
		[{ stream: true, messages: big }, true],
		[{ messages: big, stream: true }, true],
		[{ model: "m", messages: big, stream: false }, false],
		[{ messages: big }, false],
		// Only the body's own key counts, not the same words in a message.
		[{ messages: [{ role: "user", content: `${"x".repeat(LIMIT)} "stream": true` }] }, false],
	]) {
		const error = await tooBig(body);
		assert.deepEqual([error.status, error.streaming], [413, streaming], JSON.stringify(body).slice(0, 40));
	}
});

test("past twice the limit, the body isn't read any further, and the answer is the plain 413", async () => {
	let read = 0;
	const endless = Readable.from((function* () {
		for (;;) {
			read += 16 * 1024;
			yield Buffer.from(`{"stream": true, "messages": "${"x".repeat(16 * 1024)}`).subarray(0, 16 * 1024);
		}
	})());
	const error = await readJsonBody(endless, LIMIT).then(() => assert.fail("not refused"), (caught) => caught);
	assert.deepEqual([error.status, error.streaming], [413, false]);
	assert.ok(read <= 2 * LIMIT + 32 * 1024, `read ${read} bytes`);
});
