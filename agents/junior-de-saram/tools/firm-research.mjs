// The firm's own research service: an AI over the firm's documents, books, Acts and regulations. It streams its
// answer, with notes about its progress inside <think> tags.
const MODEL = "junior-de-saram-01";
const TIMEOUT_MS = 1_200_000;

function setting(name) {
	const value = process.env[name];
	if (!value) throw new Error(`Missing ${name} configuration`);
	return value;
}

// The service's notes are never shown as they are: only one of these lines.
function progressLine(note) {
	const text = note.toLowerCase();
	if (/search|retriev|source|document/.test(text)) return "Searching the firm’s legal sources and checking relevant documents…";
	if (/cit|answer|synth|summari/.test(text)) return "Checking source links and preparing the legal answer…";
	return undefined;
}

export async function firmResearch({ question, context }, { onProgress = () => {} } = {}) {
	const response = await fetch(`${setting("DESARAM_RESEARCH_URL").replace(/\/$/, "")}/v1/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${setting("DESARAM_RESEARCH_KEY")}` },
		body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: context ? `${context}\n\n${question}` : question }], stream: true, stream_options: { include_usage: true } }),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!response.ok) throw new Error(`Service returned HTTP ${response.status}`);
	let answer = "";
	let buffer = "";
	let notes = "";
	let lastLine = "";
	let usage;
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	while (true) {
		const { done, value } = await reader.read();
		buffer += done ? "\n" : decoder.decode(value, { stream: true });
		for (const line of buffer.split(/\r?\n/).slice(0, -1)) {
			if (!line.startsWith("data:")) continue;
			const raw = line.slice(5).trim();
			if (!raw || raw === "[DONE]") continue;
			let event;
			try { event = JSON.parse(raw); } catch { continue; }
			if (event.error) throw new Error("Service reported a streaming error");
			if (event.usage) usage = event.usage;
			const content = event.choices?.[0]?.delta?.content || "";
			if (!content) continue;
			answer += content;
			notes += content;
			const finished = [...notes.matchAll(/<think>([\s\S]*?)<\/think>/gi)];
			for (const note of finished) {
				const shown = progressLine(note[1]);
				if (shown && shown !== lastLine) { onProgress(shown); lastLine = shown; }
			}
			if (finished.length) notes = notes.slice(finished.at(-1).index + finished.at(-1)[0].length);
			if (notes.length > 8192) notes = notes.slice(-8192);
		}
		buffer = buffer.slice(buffer.lastIndexOf("\n") + 1);
		if (done) break;
	}
	const text = answer.replace(/<think>[\s\S]*?<\/think>\s*/gi, "").replace(/<think>[\s\S]*$/i, "").trim();
	if (!text) throw new Error("Service returned no answer");
	return { text, usage };
}
