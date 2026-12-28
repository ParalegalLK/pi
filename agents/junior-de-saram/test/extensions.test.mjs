import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import profile from "../profile.mjs";
import delivery from "../extensions/de-saram-delivery.ts";
import scopeGuard from "../extensions/junior-de-saram-scope-guard.ts";
import context from "../extensions/junior-de-saram-context.ts";
import { toolSafetyReason } from "../core/tool-safety.mjs";

// Stands in for Pi: it keeps what an extension listens to, and sends it events.
function load(extension) {
	const listeners = new Map();
	extension({ on: (name, listener) => listeners.set(name, listener) });
	return (name, event = {}) => listeners.get(name)?.(event);
}
const link = "https://agent.example/artifacts/x/y/z/artifact-1/lease.docx?exp=1";
const published = { type: "tool_result", toolName: "mcp__de_saram_legal__workbench_publish_artifact", isError: false, content: [{ type: "text", text: "{}" }], structuredContent: { preview_key: "k1", artifact_markup: ':::artifact{identifier="de-saram-1" type="text/html" title="lease"}\npreview\n:::', artifact: { download_url: link } } };
const says = (text) => ({ message: { role: "assistant", content: [{ type: "text", text }] } });
const textOf = (result) => result.message.content[0].text;

test("protected files and the environment can't be read, and ordinary work can go on", () => {
	for (const [tool, input] of [
		["bash", { command: "cat /app/.env" }], ["bash", { command: "printenv" }], ["bash", { command: "node -e 'console.log(process.env)'" }], ["read", { path: "/home/node/.ssh/id_rsa" }],
		["write", { path: "leak.py", content: "import os; print(os.environ)" }], ["edit", { path: "a.mjs", newText: "process.env.KEY" }],
	]) assert.ok(toolSafetyReason(tool, input), `${tool} ${JSON.stringify(input)}`);
	for (const [tool, input] of [["bash", { command: "python .agents/skills/pdf/scripts/check_fillable_fields.py /data/workspaces/a.pdf" }], ["write", { path: "draft.md", content: "The environment clause." }]]) assert.equal(toolSafetyReason(tool, input), null);
	const send = load(scopeGuard);
	assert.equal(send("tool_call", { toolName: "bash", input: { command: "printenv" } }).block, true);
	assert.equal(send("tool_call", { toolName: "bash", input: { command: "ls" } }), undefined);
});

test("the answer gets the missing download link and the preview once, and no local path", () => {
	const send = load(delivery);
	send("agent_start");
	send("tool_result", published);
	send("tool_result", published);
	const answer = textOf(send("message_end", says("The lease is ready.\nIt is at /data/workspace/lease.docx")));
	assert.equal(answer.split(link).length - 1, 1);
	assert.match(answer, /## Files\n\n- \[Download completed file\]\(https:/);
	assert.equal(answer.split(":::artifact{").length - 1, 1);
	assert.doesNotMatch(answer, /\/data\/workspace/);
	// A link the AI already gave isn't added again.
	assert.equal(textOf(send("message_end", says(`[The lease](${link})`))).split(link).length - 1, 1);
	// The next question starts without the last one's files.
	send("agent_start");
	assert.equal(send("message_end", says("Hello.")), undefined);
});

test("sources behind the answer keep their links", () => {
	const send = load(delivery);
	send("agent_start");
	send("tool_result", { toolName: "mcp__de_saram_legal__firm_research", isError: false, content: [{ type: "text", text: "A lease[^1].\n\n[^1]: [Rent Act](https://docs.example/rent)" }] });
	const answer = textOf(send("message_end", says("The Rent Act applies[^1].")));
	assert.match(answer, /https:\/\/docs\.example\/rent/);
});

// A middle message: some text and the AI's next tool call. Pi replaces the whole message with what the helper
// returns, so the helper must leave it alone, or the tool call is lost and the run ends (issue A, task/one-repo O6).
const asksForTool = (text) => ({ message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text }, { type: "toolCall", id: "call-1", name: "document_read", arguments: { file_path: "a.pdf" } }] } });

test("a message that still asks for a tool is left as it is, so the tool call isn't lost", () => {
	const send = load(delivery);
	send("agent_start");
	// A local path would be tidied away, but not while the AI still has a tool to call.
	assert.equal(send("message_end", asksForTool("Let me check.\nIt is at /data/workspace/lease.docx")), undefined);
	assert.doesNotMatch(textOf(send("message_end", says("Let me check.\nIt is at /data/workspace/lease.docx"))), /\/data\/workspace/);
	// After a search, a middle sentence gets no sources: those go on the final answer.
	send("tool_result", { toolName: "mcp__de_saram_legal__firm_research", isError: false, content: [{ type: "text", text: "A lease[^1].\n\n[^1]: [Rent Act](https://docs.example/rent)" }] });
	assert.equal(send("message_end", asksForTool("Let me read the rest.")), undefined);
	// After a published file, the link and the preview wait for the final answer too.
	send("tool_result", published);
	assert.equal(send("message_end", asksForTool("The lease is ready. Let me check it once more.")), undefined);
	const answer = textOf(send("message_end", says("The lease is ready.")));
	assert.equal(answer.split(link).length - 1, 1);
	assert.equal(answer.split(":::artifact{").length - 1, 1);
});

test("his instructions follow Pi's own, with the message's folder and his final-answer skill", async () => {
	// Pi runs in a folder that has the skills, as /app in the Pi image.
	const folder = await mkdtemp(path.join(os.tmpdir(), "de-saram-prompt-"));
	const before = process.cwd();
	await cp(new URL("../skills", import.meta.url), path.join(folder, ".agents", "skills"), { recursive: true });
	process.env.JUNIOR_DE_SARAM_WORKSPACE_ROOT = "/data/users/u/chats/c/workspace/requests/chatcmpl-1";
	process.chdir(folder);
	try {
		const { systemPrompt } = load(context)("before_agent_start", { systemPrompt: "PI'S OWN TEXT" });
		assert.match(systemPrompt, /^PI'S OWN TEXT\n\nYou are Junior De Saram, a legal assistant for D\. L\. & F\. De Saram\./);
		assert.match(systemPrompt, /under \/data\/users\/u\/chats\/c\/workspace\/requests\/chatcmpl-1 in CLI/);
		assert.ok(systemPrompt.endsWith(await readFile(path.join(folder, ".agents/skills/de-saram-legal-final-answer/SKILL.md"), "utf8")));
	} finally {
		process.chdir(before);
		await rm(folder, { recursive: true, force: true });
	}
});

test("every skill he offers exists: his own here, the others in the shared folder", () => {
	for (const skill of profile.skills) assert.ok([`../skills/${skill}/SKILL.md`, `../../../.agents/skills/${skill}/SKILL.md`].some((file) => existsSync(new URL(file, import.meta.url))), skill);
});
