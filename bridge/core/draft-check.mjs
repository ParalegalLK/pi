import path from "node:path";
import { readChatText } from "./chat-scope.mjs";

// Checks a finished draft for open placeholders and gives its headings. It is not legal validation.
export async function validateDraft(args, { onProgress = () => {} } = {}) {
	if (!args.file_path) throw new Error("file_path is required");
	onProgress("Checking the native draft for unresolved placeholders and drafting hygiene…");
	const text = await readChatText(args.file_path);
	if (!text.trim()) throw new Error("The supplied draft file is empty. Write the completed draft to the configured workspace before validating or rendering it.");
	const flags = [];
	for (const marker of ["[FILL]", "[ASSUMED]", "[TODO]", "TBD", "TO BE CONFIRMED"]) {
		const count = text.split(marker).length - 1;
		if (count) flags.push({ type: "placeholder", marker, count });
	}
	const headings = [...text.matchAll(/^(#{1,6})\s+(.+)$/gm)].map((match) => ({ level: match[1].length, text: match[2].trim() }));
	return {
		file_path: path.resolve(args.file_path),
		flags,
		headings,
		looks_like_markdown: /(^|\n)#{1,6}\s+/.test(text),
		instruction: "Resolve or clearly disclose every remaining assumption and placeholder before final delivery. Validate legal propositions with RAG; a precedent excerpt is not legal authority.",
	};
}
