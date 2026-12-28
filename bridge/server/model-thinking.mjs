// LibreChat's Thoughts box shows what the bridge streams as "reasoning_content", as plain text with its
// line breaks, not Markdown. This writer carries the text that goes there: the bridge's short step lines
// (JS_THINKING_DISPLAY=fixed), or the model's own thinking as it streams (model).
//
// Pi gives every provider's thinking as the same events, so one writer serves every model: a
// message_update whose assistantMessageEvent is thinking_start, then thinking_delta pieces, then
// thinking_end. That's Gemini's thought summaries, Claude's summarized thinking and GPT's reasoning summaries. No
// provider returns the raw chain of thought, and a redacted block has no pieces, so it writes nothing.
//
// It also keeps the browser's page live. LibreChat drops the bridge's ": keep-alive" comments, so during a
// long quiet step, such as a translation check, the browser got nothing for minutes, and its page could
// stop updating although the answer came. keepAlive() writes a zero-width space after quietMs with nothing
// written: invisible in the box, but real text that reaches the browser, as RAG Chat Server's heartbeat is.
export function createThoughtsWriter(write, { now = () => Date.now(), quietMs = 15_000 } = {}) {
	// The last two characters written, so new text starts on a fresh line.
	let tail = "";
	// A trailing "*" held back: it may be half of a "**" split across two pieces.
	let heldStar = "";
	let inThinking = false;
	let lastWasThinking = false;
	let lastWriteAt = now();

	function out(text) {
		if (!text) return;
		write(text);
		tail = (tail + text).slice(-2);
		lastWriteAt = now();
	}

	// A fresh line, or a blank line before the next part, unless nothing has been written yet.
	function startOnNewLine(blankLine) {
		if (!tail) return;
		if (blankLine) out(tail === "\n\n" ? "" : tail.endsWith("\n") ? "\n" : "\n\n");
		else if (!tail.endsWith("\n")) out("\n");
	}

	function endThinking() {
		if (inThinking) {
			// A "*" still held at the end wasn't half of a "**".
			out(heldStar);
			if (!tail.endsWith("\n")) out("\n");
			inThinking = false;
			lastWasThinking = true;
		}
		heldStar = "";
	}

	return {
		// A step line, on a line of its own. With only these, the output is exactly as before.
		line(message) {
			endThinking();
			startOnNewLine(lastWasThinking);
			out(`${message}\n`);
			lastWasThinking = false;
		},
		// One of Pi's events. Only thinking pieces are written, as they arrive. Models write their
		// headings in Markdown bold, and the box shows plain text, so the "**" markers go.
		thinking(event) {
			const part = event?.type === "message_update" ? event.assistantMessageEvent : undefined;
			if (part?.type === "thinking_start" || part?.type === "thinking_end") return endThinking();
			if (part?.type !== "thinking_delta" || typeof part.delta !== "string") return;
			let text = (heldStar + part.delta).replaceAll("**", "");
			heldStar = "";
			if (text.endsWith("*")) {
				heldStar = "*";
				text = text.slice(0, -1);
			}
			if (!inThinking) text = text.replace(/^\n+/, "");
			if (!text) return;
			if (!inThinking) {
				startOnNewLine(true);
				inThinking = true;
			}
			out(text);
		},
		// Called every few seconds. Says whether it wrote. It leaves the line tracking alone, so the
		// next line or thinking piece starts where it would have.
		keepAlive() {
			if (now() - lastWriteAt < quietMs) return false;
			write("\u200b");
			lastWriteAt = now();
			return true;
		},
	};
}
