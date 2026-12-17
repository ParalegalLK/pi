// Quick public web search: Google's results, through Serper.
export async function publicWebSearch({ query, max_results }) {
	const key = process.env.SERPER_API_KEY;
	if (!key) throw new Error("Missing SERPER_API_KEY configuration");
	const response = await fetch("https://google.serper.dev/search", {
		method: "POST",
		headers: { "content-type": "application/json", "X-API-KEY": key },
		body: JSON.stringify({ q: query, num: max_results || 10 }),
		signal: AbortSignal.timeout(30_000),
	});
	if (!response.ok) throw new Error(`Search returned HTTP ${response.status}`);
	const data = await response.json();
	return { results: (data.organic || []).map(({ title, link, snippet, date }) => ({ title, link, snippet, date })) };
}
