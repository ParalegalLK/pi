function nonNegativeNumber(value) {
	const number = Number(value);
	return Number.isFinite(number) && number > 0 ? number : 0;
}

export function createUsageTotals() {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
		totalTokens: 0,
	};
}

export function addAssistantUsage(totals, usage) {
	if (!usage || typeof usage !== "object") return totals;
	totals.inputTokens += nonNegativeNumber(usage.input);
	totals.outputTokens += nonNegativeNumber(usage.output);
	totals.cacheReadTokens += nonNegativeNumber(usage.cacheRead);
	totals.cacheWriteTokens += nonNegativeNumber(usage.cacheWrite);
	totals.reasoningTokens += nonNegativeNumber(usage.reasoning);
	totals.totalTokens += nonNegativeNumber(usage.totalTokens);
	return totals;
}

export function openAiUsage(totals) {
	if (!totals || !Object.values(totals).some((value) => value > 0)) return undefined;
	const promptTokens = totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens;
	const completionTokens = totals.outputTokens;
	return {
		prompt_tokens: promptTokens,
		completion_tokens: completionTokens,
		total_tokens: totals.totalTokens || promptTokens + completionTokens,
		prompt_tokens_details: { cached_tokens: totals.cacheReadTokens },
		completion_tokens_details: { reasoning_tokens: totals.reasoningTokens },
	};
}

// Adds OpenAI-style usage notes together, such as Pi's and each RAG call's, for LibreChat's meter. Missing
// notes are skipped, and no note at all gives undefined, so no usage is sent.
export function sumOpenAiUsage(...usages) {
	const notes = usages.filter((usage) => usage && typeof usage === "object");
	if (!notes.length) return undefined;
	const sum = (read) => notes.reduce((total, usage) => total + nonNegativeNumber(read(usage)), 0);
	return {
		prompt_tokens: sum((usage) => usage.prompt_tokens),
		completion_tokens: sum((usage) => usage.completion_tokens),
		total_tokens: sum((usage) => usage.total_tokens || nonNegativeNumber(usage.prompt_tokens) + nonNegativeNumber(usage.completion_tokens)),
		prompt_tokens_details: { cached_tokens: sum((usage) => usage.prompt_tokens_details?.cached_tokens) },
		completion_tokens_details: { reasoning_tokens: sum((usage) => usage.completion_tokens_details?.reasoning_tokens) },
	};
}

// Pi's model calls for one request, per provider and model, for its usage record (usage-ledger.mjs). The
// fields match RAG Chat Server's records (scripts/chat_usage.py usage_by_model): input is the uncached part,
// and output includes thinking, as Pi's own usage already counts it. totals is the same, for openAiUsage().
export function createModelUsage() {
	return { totals: createUsageTotals(), models: new Map() };
}

// One assistant message is one model call. A message without usage isn't counted.
export function addModelUsage(modelUsage, message) {
	const usage = message?.usage;
	if (!usage || typeof usage !== "object") return modelUsage;
	addAssistantUsage(modelUsage.totals, usage);
	const provider = String(message.provider || "unknown");
	const model = String(message.model || "unknown");
	const key = `${provider}/${model}`;
	if (!modelUsage.models.has(key)) modelUsage.models.set(key, { provider, model, reported_models: new Set(), calls: 0, input: 0, cached_input: 0, cache_write: 0, output: 0, thinking: 0, cost_estimate_usd: 0 });
	const entry = modelUsage.models.get(key);
	entry.calls += 1;
	entry.input += nonNegativeNumber(usage.input);
	entry.cached_input += nonNegativeNumber(usage.cacheRead);
	entry.cache_write += nonNegativeNumber(usage.cacheWrite);
	entry.output += nonNegativeNumber(usage.output);
	entry.thinking += nonNegativeNumber(usage.reasoning);
	// Pi's own estimate, from its model catalog's prices. Billing will use our own price list (metering CD3).
	entry.cost_estimate_usd += nonNegativeNumber(usage.cost?.total);
	// The model the provider says answered, when it isn't the one asked for.
	if (typeof message.responseModel === "string" && message.responseModel) entry.reported_models.add(message.responseModel);
	return modelUsage;
}

// Rounds to millionths of a dollar, so sums carry no floating-point noise.
export function roundUsd(value) {
	return Math.round(value * 1e6) / 1e6;
}

// The per-model list a usage record stores.
export function modelUsageList(modelUsage) {
	return [...(modelUsage?.models.values() ?? [])].map((entry) => ({ ...entry, reported_models: [...entry.reported_models].sort(), cost_estimate_usd: roundUsd(entry.cost_estimate_usd) }));
}

export function requestsStreamUsage(body) {
	return body?.streamUsage === true || body?.stream_options?.include_usage === true;
}
