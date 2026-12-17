import assert from "node:assert/strict";
import test from "node:test";
import { createThoughtsWriter } from "../server/model-thinking.mjs";

// One of Pi's events for a piece of the model's streamed output.
const piece = (type, fields = {}) => ({ type: "message_update", assistantMessageEvent: { type, contentIndex: 0, ...fields } });
// One whole thinking block, streamed in these pieces.
const block = (...deltas) => [piece("thinking_start"), ...deltas.map((delta) => piece("thinking_delta", { delta })), piece("thinking_end", { content: deltas.join("") })];

function writerWithLog() {
	const writes = [];
	const writer = createThoughtsWriter((text) => writes.push(text));
	return { writer, writes, text: () => writes.join("") };
}

test("step lines alone come out exactly as before, one per line", () => {
	const { writer, text } = writerWithLog();
	writer.line("I’m reviewing your request and planning the legal work…");
	writer.line("Researching Sri Lankan legal authorities and checking the cited sources…");
	assert.equal(text(), "I’m reviewing your request and planning the legal work…\nResearching Sri Lankan legal authorities and checking the cited sources…\n");
});

test("the model's thinking is written piece by piece, as it arrives", () => {
	const { writer, writes } = writerWithLog();
	for (const event of block("Okay, I'm ", "zeroing in on ", "limitation periods.")) writer.thinking(event);
	assert.deepEqual(writes, ["Okay, I'm ", "zeroing in on ", "limitation periods.", "\n"]);
});

test("headings lose their Markdown bold markers, even when a marker is split across pieces", () => {
	const { writer, text } = writerWithLog();
	for (const event of block("**Analyzing Legal", " Constraints*", "*\n\nOkay, I'm ready.")) writer.thinking(event);
	assert.equal(text(), "Analyzing Legal Constraints\n\nOkay, I'm ready.\n");
});

test("a single * that isn't half of a ** is kept", () => {
	const { writer, text } = writerWithLog();
	for (const event of block("Section 6* applies to written promises*")) writer.thinking(event);
	assert.equal(text(), "Section 6* applies to written promises*\n");
});

test("thinking blocks and step lines are kept apart by blank lines", () => {
	const { writer, text } = writerWithLog();
	writer.line("I’m reviewing your request and planning the legal work…");
	for (const event of block("First thought.")) writer.thinking(event);
	writer.line("Researching Sri Lankan legal authorities and checking the cited sources…");
	for (const event of block("Second thought.")) writer.thinking(event);
	for (const event of block("\n\nThird thought.")) writer.thinking(event);
	assert.equal(text(), [
		"I’m reviewing your request and planning the legal work…",
		"",
		"First thought.",
		"",
		"Researching Sri Lankan legal authorities and checking the cited sources…",
		"",
		"Second thought.",
		"",
		"Third thought.",
		"",
	].join("\n"));
});

test("a step line in the middle of a thinking block still gets a line of its own", () => {
	const { writer, text } = writerWithLog();
	writer.thinking(piece("thinking_start"));
	writer.thinking(piece("thinking_delta", { delta: "Still thinking" }));
	writer.line("The requested legal work is still being prepared…");
	assert.equal(text(), "Still thinking\n\nThe requested legal work is still being prepared…\n");
});

test("empty and redacted thinking write nothing, and other events are ignored", () => {
	const { writer, writes } = writerWithLog();
	const events = [
		...block(),
		piece("thinking_start"),
		piece("thinking_end", { content: "[Reasoning redacted]" }),
		piece("thinking_delta", { delta: "" }),
		piece("text_delta", { delta: "The answer itself" }),
		{ type: "tool_execution_start", toolName: "rag_chat_research" },
		{ type: "message_end", message: { role: "assistant" } },
	];
	for (const event of events) writer.thinking(event);
	assert.deepEqual(writes, []);
});

test("a lone * held at the end of a block doesn't leak into the next one", () => {
	const { writer, text } = writerWithLog();
	for (const event of block("*")) writer.thinking(event);
	for (const event of block("Next thought.")) writer.thinking(event);
	assert.equal(text(), "Next thought.\n");
});

// The browser's page stalled during a long quiet step, because LibreChat drops comments.
const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);

test("after 15 s with nothing written, keepAlive writes one invisible character, and then waits again", () => {
	let clock = 0;
	const writes = [];
	const writer = createThoughtsWriter((text) => writes.push(text), { now: () => clock });
	clock = 14_999;
	assert.equal(writer.keepAlive(), false, "not yet quiet for 15 s");
	clock = 15_000;
	assert.equal(writer.keepAlive(), true);
	assert.deepEqual(writes, [ZERO_WIDTH_SPACE]);
	clock = 20_000;
	assert.equal(writer.keepAlive(), false, "the keep-alive itself counts as written text");
	clock = 30_000;
	assert.equal(writer.keepAlive(), true);
	assert.deepEqual(writes, [ZERO_WIDTH_SPACE, ZERO_WIDTH_SPACE]);
});

test("real text resets the quiet time, and a keep-alive doesn't change where the next line starts", () => {
	let clock = 0;
	const writes = [];
	const writer = createThoughtsWriter((text) => writes.push(text), { now: () => clock });
	writer.line("Checking the progress of the document translation…");
	clock = 10_000;
	assert.equal(writer.keepAlive(), false, "a line was written 10 s ago");
	clock = 25_000;
	assert.equal(writer.keepAlive(), true);
	writer.line("Sending the document for translation while preserving its legal meaning…");
	assert.equal(
		writes.join(""),
		`Checking the progress of the document translation…\n${ZERO_WIDTH_SPACE}Sending the document for translation while preserving its legal meaning…\n`,
		"no extra line break around the keep-alive",
	);
});
