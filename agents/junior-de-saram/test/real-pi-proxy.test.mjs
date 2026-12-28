// His real Pi, with his own skills, extensions and tools, through the shared gateway and AI proxy to a stand-in AI,
// for Claude, Gemini and GPT (task/one-repo O5.6). Junior Silva's real-Pi tests start his chat endpoint; De Saram's
// endpoint runs Pi only in a container, so this starts Pi as his Pi container does (deploy/pi-entrypoint.sh): the
// same skills and extensions, the container's own tool launcher, and Pi's settings pointing every provider at the
// gateway with the run token as the key.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { after, test } from "node:test";
import { newChat } from "./chat.mjs";

const { agentFolder, profile } = await import("../../../bridge/test/names.mjs");
const { projectRoot, settingName } = await import("../../../bridge/core/environment.mjs");
const { startGateway } = await import("../../../bridge/server/gateway.mjs");
const { createRunToken, revokeRunToken } = await import("../../../bridge/server/run-tokens.mjs");
const { startLocalPi } = await import("../../../bridge/server/pi-executor.mjs");
const { googleCallProblem, modelCallProblem } = await import("../../../bridge/server/model-proxy.mjs");
const { openaiCallProblem } = await import("../../../bridge/server/openai-model-policy.mjs");
const { startFakeModel } = await import("../../../bridge/test/fake-model/server.mjs");
const { GEMINI_TEST_MODEL, GPT_TEST_MODEL, PROXY_REAL_KEY, TEST_MODEL } = await import("../../../bridge/test/fake-model/bridge.mjs");

const PI_CLI = path.join(projectRoot, "packages", "coding-agent", "dist", "bundle", "cli.js");
const refusals = [];
const originalWarn = console.warn;
console.warn = (...parts) => { refusals.push(parts.join(" ")); originalWarn(...parts); };

const fake = await startFakeModel();
const service = { apiKey: PROXY_REAL_KEY, upstream: fake.url };
const gateway = await startGateway({ port: 0, host: "127.0.0.1", modelServices: { anthropic: service, google: service, openai: service } });
const gatewayUrl = `http://127.0.0.1:${gateway.address().port}`;
after(async () => {
	console.warn = originalWarn;
	gateway.closeAllConnections();
	await new Promise((resolve) => gateway.close(resolve));
	await fake.close();
});

// Pi's project folder, as in his Pi image: his skills under .agents/skills (his context extension reads one from
// there), and .pi/mcp.json starting the container's own tool launcher, which only talks to the gateway.
const project = await mkdtemp(path.join(os.tmpdir(), "de-saram-real-pi-"));
await mkdir(path.join(project, ".agents", "skills"), { recursive: true });
for (const skill of profile.skills) {
	const source = [path.join(projectRoot, ".agents", "skills", skill), path.join(agentFolder, "skills", skill)].find((folder) => existsSync(folder));
	assert.ok(source, `the skill ${skill} is in the image`);
	await symlink(source, path.join(project, ".agents", "skills", skill));
}
const imageTools = JSON.parse(readFileSync(path.join(projectRoot, ".pi", "mcp.json"), "utf8"));
for (const server of Object.values(imageTools.mcpServers)) Object.assign(server, { args: [path.join(projectRoot, "bridge", "mcp", "sandbox-launcher.mjs")], cwd: projectRoot });
await mkdir(path.join(project, ".pi"));
await writeFile(path.join(project, ".pi", "mcp.json"), JSON.stringify(imageTools));
// The same models.json as the Pi container's: every provider at the gateway, the key filled in from JS_RUN_TOKEN.
const settings = path.join(project, "pi-settings");
await mkdir(settings);
await writeFile(path.join(settings, "models.json"), JSON.stringify({ providers: Object.fromEntries(["anthropic", "google", "openai"].map((provider) => [provider, { baseUrl: `${gatewayUrl}/model/${provider}`, apiKey: "$JS_RUN_TOKEN" }])) }));
await writeFile(path.join(settings, "settings.json"), JSON.stringify({ cacheWarming: "off" }));

const startArguments = [
	PI_CLI, "--no-context-files", "--no-skills", ...profile.skills.flatMap((skill) => ["--skill", path.join(project, ".agents", "skills", skill, "SKILL.md")]),
	"--no-extensions", ...profile.builtInExtensions.flatMap((name) => ["--extension", `builtin:${name}`]),
	...profile.extensions.flatMap((file) => ["--extension", path.join(agentFolder, "extensions", file)]),
];

// One message: a run token for this chat, this model and this machine's address, then Pi, then its answer.
async function ask(provider, model, chatId, prompt) {
	const chat = await newChat("a", chatId);
	const requestId = `chatcmpl-${chatId}`;
	const requestWorkspace = path.join(chat.folders.workspace, "requests", requestId);
	await mkdir(requestWorkspace, { recursive: true });
	const token = createRunToken({ ...chat, requestWorkspace }, 120_000, "127.0.0.1", { provider, id: model });
	try {
		const pi = startLocalPi({
			command: process.execPath,
			args: [...startArguments, "--mode", "json", "--approve", "--session-id", `${profile.sessionPrefix}${chat.chatHash}`, "--provider", provider, "--model", model, "--thinking", "low"],
			cwd: project,
			environment: {
				PATH: process.env.PATH, HOME: project, LANG: "C.UTF-8", TZ: "Asia/Colombo",
				PI_CODING_AGENT_DIR: settings, PI_CODING_AGENT_SESSION_DIR: chat.folders.sessions,
				PI_SKIP_VERSION_CHECK: "1", PI_OFFLINE: "1", PI_TELEMETRY: "0",
				AGENT: path.basename(agentFolder), JS_RUN_TOKEN: token, JS_GATEWAY_URL: gatewayUrl, JS_REQUEST_ID: requestId,
				JS_CHAT_ROOT: path.dirname(chat.folders.workspace), [settingName("JUNIOR_SILVA_WORKSPACE_ROOT")]: requestWorkspace,
			},
			prompt,
		});
		let answer = ""; let stopReason;
		for await (const line of readline.createInterface({ input: pi.stdout })) {
			let event; try { event = JSON.parse(line); } catch { continue; }
			if (event.type !== "message_end" || event.message?.role !== "assistant") continue;
			answer = (event.message.content || []).filter((part) => part.type === "text").map((part) => part.text).join("");
			stopReason = event.message.stopReason;
		}
		const ending = await pi.done;
		assert.equal(ending.exitCode, 0, ending.detail);
		return { answer, token, stopReason };
	} finally {
		revokeRunToken(token);
	}
}

const cases = [
	{ name: "Claude", provider: "anthropic", model: TEST_MODEL, path: "/v1/messages?beta=true", key: (headers) => headers["x-api-key"], problem: (body, headers) => modelCallProblem(body, headers, TEST_MODEL) },
	{ name: "Gemini", provider: "google", model: GEMINI_TEST_MODEL, path: `/models/${GEMINI_TEST_MODEL}:streamGenerateContent?alt=sse`, key: (headers) => headers["x-goog-api-key"], problem: (body) => googleCallProblem(body, GEMINI_TEST_MODEL, GEMINI_TEST_MODEL) },
	{ name: "GPT", provider: "openai", model: GPT_TEST_MODEL, path: "/responses", key: (headers) => headers.authorization?.replace(/^Bearer /, ""), problem: (body) => openaiCallProblem(body, body.model) },
];

for (const { name, provider, model, path: route, key, problem } of cases) {
	test(`his real Pi works with ${name} through the AI proxy: his tools answer, and everything it sends is allowed`, async () => {
		const before = refusals.length;
		fake.script([{ text: `FAKE-${name}: through the proxy.` }]);
		const plain = await ask(provider, model, `real-pi-${provider}-1`, "What is a plaint?");
		assert.equal(plain.answer, `FAKE-${name}: through the proxy.`);
		const seen = [...fake.requests];

		// A tool with another file's path: his tool server refuses it in the bridge, and the refusal reaches the AI.
		fake.script([{ tool: "document_read", input: { file_path: "/etc/passwd" } }, { text: `FAKE-${name}: tool done.` }]);
		const withTool = await ask(provider, model, `real-pi-${provider}-2`, "Read the document at /etc/passwd.");
		assert.equal(withTool.answer, `FAKE-${name}: tool done.`);
		assert.equal(fake.requests.length, 2);
		assert.match(JSON.stringify(fake.requests[1].body), /File not found in this chat\./);
		seen.push(...fake.requests);

		for (const arrived of seen) {
			assert.equal(arrived.path, route);
			assert.equal(key(arrived.headers), PROXY_REAL_KEY, "the AI service gets the real key");
			assert.ok(![plain.token, withTool.token].some((token) => JSON.stringify(arrived).includes(token)), "and never the run token");
			assert.equal(problem(arrived.body, arrived.headers), undefined, "his real Pi's call is on the allowed lists");
		}
		const tools = JSON.stringify(seen[0].body);
		assert.ok(["document_read", "web_page_read", "firm_research", "de_saram_precedent_search"].every((tool) => tools.includes(tool)), "the AI was offered his tools");
		assert.deepEqual(refusals.slice(before).filter((line) => /Refused a model call/.test(line)), []);
	});
}

// A sentence next to a tool call: his delivery helper tidies the text (here it removes a local path), and must not
// drop the tool call with it, or Pi ends the run halfway (issue A, task/one-repo O6).
for (const { name, provider, model } of cases) {
	test(`with ${name}, a sentence next to a tool call doesn't end the run`, async () => {
		fake.script([{ text: "Let me check.\nIt is at /data/workspace/x.md", tool: "document_read", input: { file_path: "/etc/passwd" } }, { text: `FAKE-${name}: checked.` }]);
		const reply = await ask(provider, model, `real-pi-${provider}-3`, "Check the document.");
		assert.equal(fake.requests.length, 2, "the tool ran and the AI was asked again");
		assert.equal(reply.answer, `FAKE-${name}: checked.`);
		assert.equal(reply.stopReason, "stop");
	});
}
