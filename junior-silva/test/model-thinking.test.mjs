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
