import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadAgent } from "../core/agent.mjs";
import { agent, agentFolder, projectRoot, settingName } from "../core/environment.mjs";

const serverPath = fileURLToPath(new URL("../server/openai.mjs", import.meta.url));

async function agentsFolder(t, names) {
	const root = await mkdtemp(path.join(os.tmpdir(), "agents-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	for (const name of names) {
		await mkdir(path.join(root, name));
		await writeFile(path.join(root, name, "profile.mjs"), `export default { name: ${JSON.stringify(`Agent ${name}`)} };\n`);
	}
	return root;
}

test("AGENT picks the agent's folder and profile", async (t) => {
	const root = await agentsFolder(t, ["one", "two"]);
	assert.deepEqual(loadAgent("two", root), { folder: path.join(root, "two"), profile: { name: "Agent two" } });
});

test("a missing or wrong AGENT is refused, and the message says what it can be", async (t) => {
	const root = await agentsFolder(t, ["one", "two"]);
	await mkdir(path.join(root, "no-profile"));
	for (const name of ["", undefined]) assert.throws(() => loadAgent(name, root), /^Error: AGENT is not configured in \.env\. .*one or two\.$/);
	for (const name of ["three", "One", "no-profile", "../one", "one/", "."]) assert.throws(() => loadAgent(name, root), /there is no such agent here\. It can be one or two\./, name);
	assert.throws(() => loadAgent("one", path.join(root, "nowhere")), /there is no agent folder here/);
});

test("the bridge doesn't start without a valid AGENT", () => {
	for (const [AGENT, message] of [["", /AGENT is not configured in \.env/], ["junior-nobody", /AGENT is "junior-nobody" in \.env, but there is no such agent here/]]) {
		const result = spawnSync(process.execPath, [serverPath], { env: { ...process.env, AGENT }, encoding: "utf8", timeout: 20_000 });
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, message);
	}
});

test("the profile names every extension in the agent's folder", async () => {
	const files = (await readdir(path.join(agentFolder, "extensions"))).sort();
	assert.deepEqual([...agent.extensions, ...agent.cliExtensions].sort(), files);
});

// deploy/ isn't in the bridge image.
const agentFiles = path.join(projectRoot, "deploy", "agent-files.mjs");
const NEEDS_DEPLOY = { skip: existsSync(agentFiles) ? false : "the bridge image doesn't hold deploy/" };

test("each image gets only its own part of the agent's folder", NEEDS_DEPLOY, async (t) => {
	const out = await agentsFolder(t, []);
	const name = path.basename(agentFolder);
	const result = spawnSync(process.execPath, [agentFiles, out], { encoding: "utf8", timeout: 20_000 });
	assert.equal(result.status, 0, result.stderr);
	const list = async (folder) => (await readdir(path.join(out, folder), { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => path.relative(path.join(out, folder), path.join(entry.parentPath, entry.name))).sort();
	assert.deepEqual(await list("runner"), [`agents/${name}/profile.mjs`]);
	assert.equal((await list("bridge")).filter((file) => file !== ".pi/mcp.json").length, (await readdir(agentFolder, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).length);
	const pi = await list("pi");
	assert.deepEqual(pi.filter((file) => !file.startsWith(".agents/skills/")), [...agent.extensions.map((file) => `agents/${name}/extensions/${file}`), ...agent.extensionFiles.map((file) => `agents/${name}/${file}`), ".pi/mcp.json", "deploy/agent-settings.sh"].sort());

	const settings = spawnSync("bash", ["-c", `source "$1"; printf '%s\\n' "$AGENT_NETWORK" "$AGENT_WORKSPACE_SETTING" "\${AGENT_EXTENSIONS[@]}"`, "-", path.join(out, "pi", "deploy", "agent-settings.sh")], { encoding: "utf8" });
	assert.deepEqual(settings.stdout.trim().split("\n"), [agent.sandbox.network, settingName("JUNIOR_SILVA_WORKSPACE_ROOT"), ...agent.extensions.map((file) => `/app/agents/${name}/extensions/${file}`)]);
});

test("the native CLI and Junior Silva's images name the tool server the same way", { skip: NEEDS_DEPLOY.skip || (path.basename(agentFolder) === "junior-silva" ? false : "only for Junior Silva") }, async (t) => {
	const out = await agentsFolder(t, []);
	spawnSync(process.execPath, [agentFiles, out], { timeout: 20_000 });
	// The bridge image's own .pi/mcp.json is the built one, so compare with the profile as well.
	for (const image of ["pi", "bridge"]) {
		const { mcpServers } = JSON.parse(await readFile(path.join(out, image, ".pi", "mcp.json"), "utf8"));
		assert.deepEqual(mcpServers, JSON.parse(await readFile(path.join(projectRoot, ".pi", "mcp.json"), "utf8")).mcpServers);
		assert.deepEqual(Object.keys(mcpServers), [agent.toolServer.name]);
	}
});

// Another agent in a copy of the project with only what the build step "agent" has.
async function buildOther(t, changes) {
	const root = await agentsFolder(t, []);
	const folder = path.join(root, "agents", "other-agent");
	for (const file of ["bridge/core/agent.mjs", "bridge/core/environment.mjs", "deploy/agent-files.mjs"]) await cp(path.join(projectRoot, file), path.join(root, file), { recursive: true });
	for (const file of ["extensions/own.ts", "extensions/dev.ts", "core/helper.mjs", "core/secret-tool.mjs", "skills/own-skill/SKILL.md"]) {
		await mkdir(path.dirname(path.join(folder, file)), { recursive: true });
		await writeFile(path.join(folder, file), file);
	}
	const none = { apt: [], pip: [], pipRemove: [] };
	const profile = { ...agent, extensions: ["own.ts"], extensionFiles: [], skills: [], builtInExtensions: [], software: { pi: none, bridge: none }, toolServer: { name: "other-legal", description: "Other tools." }, ...changes };
	await writeFile(path.join(folder, "profile.mjs"), `export default ${JSON.stringify(profile)};\n`);
	const out = path.join(root, "out");
	const result = spawnSync(process.execPath, [path.join(root, "deploy", "agent-files.mjs"), out], { env: { ...process.env, AGENT: "other-agent" }, encoding: "utf8", timeout: 20_000 });
	return { result, read: (file) => readFile(path.join(out, file), "utf8"), has: (file) => existsSync(path.join(out, file)), out };
}

test("an agent can have its own tool server name, skills in an order, extension files and software", NEEDS_DEPLOY, async (t) => {
	const built = await buildOther(t, {
		extensionFiles: ["core/helper.mjs"],
		skills: ["own-skill", "pdf"],
		builtInExtensions: ["mcp"],
		software: { pi: { apt: ["fonts-noto-core"], pip: ["PyMuPDF==1.26.6"], pipRemove: [] }, bridge: { apt: [], pip: ["markitdown[pptx]==0.1.3", "python-docx==1.2.0"], pipRemove: ["bayoo-docx"] } },
	});
	assert.equal(built.result.status, 0, built.result.stderr);
	assert.deepEqual(Object.keys(JSON.parse(await built.read("pi/.pi/mcp.json")).mcpServers), ["other-legal"]);
	assert.equal(await built.read("pi/agents/other-agent/core/helper.mjs"), "core/helper.mjs");
	assert.equal(built.has("pi/agents/other-agent/core/secret-tool.mjs"), false, "only the files it names go to Pi");
	assert.equal(built.has("bridge/agents/other-agent/core/secret-tool.mjs"), true);
	const lists = spawnSync("bash", ["-c", `source "$1"; printf '%s\n' "\${AGENT_SKILLS[@]}" -- "\${AGENT_BUILT_IN_EXTENSIONS[@]}"`, "-", path.join(built.out, "pi", "deploy", "agent-settings.sh")], { encoding: "utf8" });
	assert.deepEqual(lists.stdout.trim().split("\n"), ["/app/.agents/skills/own-skill/SKILL.md", "/app/.agents/skills/pdf/SKILL.md", "--", "mcp"]);
	assert.equal(await built.read("software/pi/apt.txt"), "fonts-noto-core\n");
	assert.equal(await built.read("software/pi/pip.txt"), "PyMuPDF==1.26.6\n");
	assert.equal(await built.read("software/bridge/pip.txt"), "markitdown[pptx]==0.1.3\npython-docx==1.2.0\n");
	assert.equal(await built.read("software/bridge/pip-remove.txt"), "bayoo-docx\n");
	assert.equal(await built.read("software/bridge/apt.txt"), "", "an empty list installs nothing");
});

test("a profile can't slip a command or an unpinned package into the images", NEEDS_DEPLOY, async (t) => {
	const none = { apt: [], pip: [], pipRemove: [] };
	const software = (list) => ({ software: { pi: { ...none, ...list }, bridge: none } });
	for (const changes of [
		software({ apt: ["curl; rm -rf /"] }), software({ apt: ["--allow-unauthenticated"] }), software({ pip: ["PyMuPDF"] }), software({ pip: ["x==1 --index-url=http://evil.example"] }), software({ pip: ["git+https://evil.example/x"] }), software({ pipRemove: ["a b"] }),
		{ skills: ["$(id)"] }, { builtInExtensions: ["mcp;id"] }, { extensionFiles: ["core/helper.mjs; id"] }, { extensionFiles: ["../../bridge/core/environment.mjs"] }, { toolServer: { name: "a b", description: "" } },
	]) {
		const { result } = await buildOther(t, changes);
		assert.equal(result.status, 1, JSON.stringify(changes));
		assert.match(result.stderr, /The profile of other-agent has/);
	}
});

test("the images can't be built for a missing or unknown agent", NEEDS_DEPLOY, async (t) => {
	const out = await agentsFolder(t, []);
	for (const [AGENT, message] of [["", /AGENT is not configured/], ["junior-nobody", /there is no such agent here/]]) {
		const result = spawnSync(process.execPath, [agentFiles, out], { env: { ...process.env, AGENT }, encoding: "utf8", timeout: 20_000 });
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, message);
	}
	assert.deepEqual(await readdir(out), [], "nothing was prepared");
});

test("the profile's names and numbers have the form Docker and the gateway need", () => {
	const { network, prefix, bridgeContainer, runnerName, runnerPort, piImage, runTimeoutMs } = agent.sandbox;
	assert.match(network, /^10\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/, "the first two numbers of a private network");
	assert.match(prefix, /^[a-z]{2,8}$/);
	for (const name of [bridgeContainer, runnerName, agent.chatModel]) assert.match(name, /^[a-z0-9][a-z0-9-]{0,62}$/);
	assert.match(piImage, /^[a-z0-9-]+:[a-z0-9.-]+$/);
	assert.match(agent.sessionPrefix, /^[a-z0-9-]+-$/);
	for (const port of [agent.port, agent.port + 1, runnerPort]) assert.ok(Number.isInteger(port) && port > 1024 && port < 65_536);
	assert.equal(new Set([agent.port, agent.port + 1, runnerPort]).size, 3, "the chat server, the gateway and the runner have their own ports");
	assert.ok(runTimeoutMs >= agent.replyTimeoutMs + 60_000, "the bridge ends a reply before the runner does");
});

test("every tool has the code that runs it, and the other way round", async () => {
	const { handlers, tools } = await import(path.join(agentFolder, "tools", "index.mjs"));
	assert.deepEqual(tools.map((tool) => tool.name).sort(), [...handlers.keys()].sort());
});

// The example isn't in the bridge image: no file named like a settings file is (.dockerignore).
const example = path.join(agentFolder, ".env.example");
const NEEDS_EXAMPLE = { skip: existsSync(example) ? false : "the bridge image doesn't hold the example settings" };

test("the example settings are for this agent, set nothing twice, and hold no secret", NEEDS_EXAMPLE, async () => {
	const lines = (await readFile(example, "utf8")).split(/\r?\n/).filter((line) => line.trim() && !line.startsWith("#"));
	const settings = lines.map((line) => /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line)?.slice(1) ?? assert.fail(`not a setting: ${line.split("=")[0]}`));
	const names = settings.map(([name]) => name);
	assert.deepEqual(names.filter((name, index) => names.indexOf(name) !== index), [], "a setting is there twice");
	assert.equal(new Map(settings).get("AGENT"), path.basename(agentFolder));
	// Only the names in the message: a value here could be a real key.
	const filled = settings.filter(([name, value]) => /KEY|SECRET|TOKEN|PASSWORD|_URI$/.test(name) && value.trim()).map(([name]) => name);
	assert.deepEqual(filled, [], "these must be empty in an example");
});

// How an agent whose .env uses other names than Junior Silva's would describe them.
const OTHER_NAMES = { settingNames: { JUNIOR_SILVA_PARSER_URL: "FIRM_PARSER_URL" }, settingPrefixes: { JUNIOR_SILVA_: "OTHER_AGENT_", JS_: "OA_" } };

test("a setting is read by the name the agent's own .env uses", () => {
	assert.equal(settingName("JS_SLOTS", OTHER_NAMES), "OA_SLOTS");
	assert.equal(settingName("JUNIOR_SILVA_API_KEY", OTHER_NAMES), "OTHER_AGENT_API_KEY");
	assert.equal(settingName("JUNIOR_SILVA_PARSER_URL", OTHER_NAMES), "FIRM_PARSER_URL", "a single name wins over its prefix");
	for (const name of ["PI_MODEL", "GEMINI_API_KEY", "WEB_SEARCH_COUNTRY", "NOT_JS_SLOTS"]) assert.equal(settingName(name, OTHER_NAMES), name);
	for (const name of ["JS_SLOTS", "JUNIOR_SILVA_API_KEY"]) assert.equal(settingName(name, {}), name, "no other names, so nothing changes");
});

test("AGENT and the agent's own setting names work from a real .env file", async (t) => {
	const root = await agentsFolder(t, []);
	await mkdir(path.join(root, "bridge", "core"), { recursive: true });
	await mkdir(path.join(root, "agents", "other"), { recursive: true });
	for (const name of ["agent.mjs", "environment.mjs"]) await cp(path.join(projectRoot, "bridge", "core", name), path.join(root, "bridge", "core", name));
	await writeFile(path.join(root, "agents", "other", "profile.mjs"), `export default ${JSON.stringify({ name: "Other", ...OTHER_NAMES })};\n`);
	await writeFile(path.join(root, ".env"), "AGENT=other\nOA_SLOTS=7\nJS_SLOTS=3\n");
	const script = `import { agent, env, requiredEnv } from ${JSON.stringify(path.join(root, "bridge", "core", "environment.mjs"))}; console.log(agent.name, env("JS_SLOTS")); requiredEnv("JUNIOR_SILVA_API_KEY");`;
	const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 20_000 });
	assert.equal(result.stdout, "Other 7\n", "the other agent's name is read, not Junior Silva's");
	assert.match(result.stderr, /Error: OTHER_AGENT_API_KEY is not configured in \.env/);
});
