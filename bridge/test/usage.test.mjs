import assert from "node:assert/strict";
import test from "node:test";
import { addAssistantUsage, addModelUsage, createModelUsage, createUsageTotals, modelUsageList, openAiUsage, requestsStreamUsage, sumOpenAiUsage } from "../server/usage.mjs";

test("assistant usage aggregates Pi token fields into an OpenAI-compatible usage object", () => {
	const totals = createUsageTotals();
	addAssistantUsage(totals, {
		input: 120,
		output: 45,
		cacheRead: 80,
		cacheWrite: 10,
		reasoning: 12,
		totalTokens: 255,
	});
	addAssistantUsage(totals, { input: 20, output: 15, totalTokens: 35 });

	assert.deepEqual(openAiUsage(totals), {
		prompt_tokens: 230,
		completion_tokens: 60,
		total_tokens: 290,
		prompt_tokens_details: { cached_tokens: 80 },
		completion_tokens_details: { reasoning_tokens: 12 },
	});
});

test("usage is omitted when Pi did not report token metadata", () => {
	assert.equal(openAiUsage(createUsageTotals()), undefined);
});

test("stream usage is opt-in through standard or LibreChat request fields", () => {
	assert.equal(requestsStreamUsage({ stream_options: { include_usage: true } }), true);
	assert.equal(requestsStreamUsage({ streamUsage: true }), true);
	assert.equal(requestsStreamUsage({ stream: true }), false);
});

// Shaped like Pi's assistant messages: input is the uncached part, and output already includes reasoning.
function assistant(provider, model, usage, extra = {}) {
	return { role: "assistant", provider, model, usage, ...extra };
}

test("Pi's model calls add up per model, in the fields of RAG's usage records", () => {
	const modelUsage = createModelUsage();
	addModelUsage(modelUsage, assistant("anthropic", "claude-sonnet-5-5", { input: 100, output: 40, cacheRead: 900, cacheWrite: 50, reasoning: 10, totalTokens: 1090, cost: { total: 0.0123456 } }));
	addModelUsage(modelUsage, assistant("anthropic", "claude-sonnet-5-5", { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 25, cost: { total: 0.0000004 } }));
	addModelUsage(modelUsage, assistant("google", "gemini-3.8-flash", { input: 7, output: 3, cacheRead: 1, cacheWrite: 0, reasoning: 2, totalTokens: 11 }, { responseModel: "gemini-3.8-flash-001" }));
	addModelUsage(modelUsage, assistant("google", "gemini-3.8-flash", undefined));

	assert.deepEqual(modelUsageList(modelUsage), [
		{ provider: "anthropic", model: "claude-sonnet-5-5", reported_models: [], calls: 2, input: 120, cached_input: 900, cache_write: 50, output: 45, thinking: 10, cost_estimate_usd: 0.012346 },
		{ provider: "google", model: "gemini-3.8-flash", reported_models: ["gemini-3.8-flash-001"], calls: 1, input: 7, cached_input: 1, cache_write: 0, output: 3, thinking: 2, cost_estimate_usd: 0 },
	], "a message without usage isn't a call");
	// LibreChat's note for the same calls: cached input counts as prompt tokens, as in OpenAI's format.
	assert.deepEqual(openAiUsage(modelUsage.totals), {
		prompt_tokens: 1078,
		completion_tokens: 48,
		total_tokens: 1126,
		prompt_tokens_details: { cached_tokens: 901 },
		completion_tokens_details: { reasoning_tokens: 12 },
	});
});

test("no model calls give an empty list", () => {
	assert.deepEqual(modelUsageList(createModelUsage()), []);
	assert.deepEqual(modelUsageList(undefined), []);
});

test("Pi's and RAG's usage notes add up for LibreChat's meter", () => {
	const pi = { prompt_tokens: 1078, completion_tokens: 48, total_tokens: 1126, prompt_tokens_details: { cached_tokens: 901 }, completion_tokens_details: { reasoning_tokens: 12 } };
	const rag = { prompt_tokens: 372397, completion_tokens: 21819, total_tokens: 394216, prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 1 } };
	// A note without totals or details still counts its prompt and completion tokens.
	const bare = { prompt_tokens: 10, completion_tokens: 5 };

	assert.deepEqual(sumOpenAiUsage(pi, undefined, rag, bare), {
		prompt_tokens: 373485,
		completion_tokens: 21872,
		total_tokens: 395357,
		prompt_tokens_details: { cached_tokens: 903 },
		completion_tokens_details: { reasoning_tokens: 13 },
	});
	assert.deepEqual(sumOpenAiUsage(pi), pi, "Pi alone is sent as before");
	assert.equal(sumOpenAiUsage(undefined), undefined, "no usage, no note");
	assert.equal(sumOpenAiUsage(), undefined);
});
