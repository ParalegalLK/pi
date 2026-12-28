import { booleanEnv, env, requiredEnv } from "../core/environment.mjs";
import { colomboNow, temporalContext } from "../core/time.mjs";

function safeQuery(value) {
	const query = String(value || "").replace(/\s+/g, " ").trim();
	if (query.length < 3 || query.length > 320) throw new Error("Public web queries must be 3–320 characters.");
	if (/\b\d{9}[Vv]\b|\b0\d{9}\b|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/.test(query)) throw new Error("Do not send personal identifiers to public web search.");
	return query;
}

// The country Google searches from. Serper's own default is the US, which ranks US pages first; Sri Lanka
// (lk) ranks Sri Lankan sources (Parliament, Gazettes, courts, local firms) higher. WEB_SEARCH_COUNTRY changes it.
// Both agents' web searches use it.
export function searchCountry() {
	const country = env("WEB_SEARCH_COUNTRY", "lk").toLowerCase();
	if (!/^[a-z]{2}$/.test(country)) throw new Error("WEB_SEARCH_COUNTRY must be a two-letter country code, such as lk.");
	return country;
}

function markdown(items) {
	return items.map((item, index) => `${index + 1}. [${item.title || "Untitled source"}](${item.link})${item.date ? ` — ${item.date}` : ""}\n${String(item.snippet || "").trim()}`).join("\n\n");
}

export async function searchPublicLegalSources(args, { onProgress = () => {} } = {}) {
	if (!booleanEnv("WEB_SEARCH_ENABLED")) throw new Error("Web search is disabled by the administrator.");
	const query = safeQuery(args.query);
	onProgress("Searching current public sources…");
	const response = await fetch(env("WEB_SEARCH_BASE_URL", "https://google.serper.dev/search"), {
		method: "POST", headers: { "Content-Type": "application/json", "X-API-KEY": requiredEnv("WEB_SEARCH_API_KEY") },
		body: JSON.stringify({ q: query, gl: searchCountry(), num: Math.min(Math.max(Number(args.max_results || 6), 1), 10) }), signal: AbortSignal.timeout(25_000),
	});
	if (!response.ok) throw new Error(`Web search failed (${response.status}).`);
	const payload = await response.json();
	const items = (payload.organic || []).filter((item) => item?.link && /^https?:\/\//.test(item.link));
	const now = colomboNow();
	return { query, researched_at: now, sources: items, answer: `# Current public-source research\n\n${temporalContext()}\n\n${markdown(items)}\n\nUse these URLs exactly when relying on a source. Search results are leads; distinguish official legal sources from reporting. These are short snippets: to read a result in full, call web_page_read with its URL, and don't rebuild a page from snippets.` };
}
