// The fixed texts the chat shows when a message can't be answered as usual (server/user-messages.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { profile } from "./names.mjs";

const { accessRefusedText, failureText, finishedAnswer, timeLimitText, tooBigText } = await import("../server/user-messages.mjs");
const LIMITS = { maxFileBytes: 50 * 1024 * 1024, maxBodyBytes: 60 * 1024 * 1024 };

test("the time limit is said in minutes, or in seconds below one minute", () => {
	assert.match(timeLimitText(1_200_000), /^\*\*I stopped, because this took longer than 20 minutes\*\*, the limit for one message\./);
	assert.match(timeLimitText(2_700_000), /longer than 45 minutes/);
	assert.match(timeLimitText(60_000), /longer than 1 minute\*\*/);
	assert.match(timeLimitText(500), /longer than 1 second\*\*/);
});

test("the size limits are the agent's own: per file, and about three quarters of a message's limit", () => {
	assert.equal(tooBigText(LIMITS.maxFileBytes, LIMITS.maxBodyBytes), "**This is too big for me.** I can read files up to 50 MB each, and about 45 MB of files in one message. Please send a smaller file, or fewer files at once.");
});

test("a refused key names the AI service, and never says why in the service's words", () => {
	assert.match(accessRefusedText("anthropic"), /Anthropic \(Claude\) didn't accept our key or account\. Please tell the administrator\./);
	assert.match(accessRefusedText("google"), /Google \(Gemini\)/);
	assert.match(accessRefusedText("openai"), /OpenAI \(GPT\)/);
	assert.match(accessRefusedText("other"), /The AI service didn't accept/);
});

test("an unfinished run with a refused key gets that text, on top of any text it wrote; a finished one doesn't", () => {
	assert.equal(finishedAnswer("", "error", "anthropic"), accessRefusedText("anthropic"));
	assert.equal(finishedAnswer("Half", "error", "google"), `${accessRefusedText("google")}\n\n---\n\nHalf`);
	assert.equal(finishedAnswer("Done.", "stop", "google"), "Done.");
	assert.match(finishedAnswer("", "error"), /^\*\*I couldn't finish this answer\.\*\*/);
});

test("what a failed message shows: its own text, the size text, a client error's message, or the general sentence", () => {
	assert.equal(failureText(Object.assign(new Error("Pi request timed out"), { userMessage: "Own text." }), LIMITS), "Own text.");
	assert.equal(failureText(Object.assign(new Error("Uploaded file exceeds the configured limit"), { status: 413 }), LIMITS), tooBigText(LIMITS.maxFileBytes, LIMITS.maxBodyBytes));
	assert.equal(failureText(Object.assign(new Error("Busy, try again later."), { status: 429, busy: true }), LIMITS), "Busy, try again later.");
	const general = `${profile.name} could not complete this request. Please retry or contact the administrator.`;
	assert.equal(failureText(new Error("ENOENT /data/users/secret-path"), LIMITS), general);
	assert.equal(failureText(undefined, LIMITS), general);
});
