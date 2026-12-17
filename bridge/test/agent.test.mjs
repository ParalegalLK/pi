import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadAgent } from "../core/agent.mjs";
import { agent, agentFolder, projectRoot } from "../core/environment.mjs";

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

test("the profile names the extensions that are there, and Pi's start-up script loads the same ones in the same order", async (t) => {
	const files = (await readdir(path.join(agentFolder, "extensions"))).sort();
	assert.deepEqual([...agent.extensions, ...agent.cliExtensions].sort(), files);
	const script = await readFile(path.join(projectRoot, "deploy", "pi-entrypoint.sh"), "utf8").catch(() => undefined);
	if (script === undefined) return t.skip("the bridge image doesn't hold the start-up script");
	assert.deepEqual([...script.matchAll(/--extension "\$EXTENSIONS\/([^"]+)"/g)].map((match) => match[1]), agent.extensions);
});

test("every tool has the code that runs it, and the other way round", async () => {
	const { handlers, tools } = await import(path.join(agentFolder, "tools", "index.mjs"));
	assert.deepEqual(tools.map((tool) => tool.name).sort(), [...handlers.keys()].sort());
});
