// Junior Silva's two helpers that change the AI's text: the file links and previews, and the research answer with
// its linked cases. Pi replaces the whole message with what a helper returns, so a message that still asks for a
// tool must be left alone, or the tool call is lost and the run ends (issue A, task/one-repo O6).
import assert from "node:assert/strict";
import { test } from "node:test";
import previewDelivery from "../extensions/librechat-preview-delivery.ts";
import citationDelivery from "../extensions/legal-research-citation-delivery.ts";

// Stands in for Pi: it keeps what a helper listens to, and sends it events.
function load(extension) {
	const listeners = new Map();
	extension({ on: (name, listener) => listeners.set(name, listener) });
	return (name, event = {}) => listeners.get(name)?.(event);
}
const says = (text) => ({ message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } });
const asksForTool = (text) => ({ message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text }, { type: "toolCall", id: "call-1", name: "workbench_publish_artifact", arguments: { file_path: "b.docx" } }] } });
const textOf = (result) => result.message.content[0].text;

test("file links: a message that still asks for a tool is left as it is, and the final answer gets the link", () => {
	const send = load(previewDelivery);
	const link = "https://agent.example/files/x/y/z/artifact-1/a.docx?exp=1";
	send("agent_start");
	send("tool_result", { toolName: "mcp__junior_silva_legal__workbench_publish_artifact", isError: false, content: [{ type: "text", text: "{}" }], structuredContent: { artifact: { download_url: link } } });
	assert.equal(send("message_end", asksForTool("The first file is ready. Now the second one.")), undefined);
	const answer = textOf(send("message_end", says("Both files are ready.")));
	assert.match(answer, /## Files\n\n- \[Download completed file\]\(https:/);
	assert.equal(answer.split(link).length - 1, 1);
});

test("research answer: a message that still asks for a tool is left as it is, and the final answer is the research answer", () => {
	const send = load(citationDelivery);
	const research = { answer: "A divorce needs malicious desertion, adultery or incurable impotence.", delivery: { mode: "direct_answer" }, linked_authorities: [] };
	send("agent_start");
	send("tool_result", { toolName: "mcp__junior_silva_legal__rag_chat_research", isError: false, content: [{ type: "text", text: JSON.stringify(research) }] });
	assert.equal(send("message_end", asksForTool("Let me also check the Ordinance.")), undefined);
	assert.equal(textOf(send("message_end", says("Here is the answer."))), research.answer);
});
