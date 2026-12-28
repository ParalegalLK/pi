// Runs the shared code for a made-up second agent, with its own names, ports, network and setting names. Any
// Junior Silva value still written in the shared code shows up here.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { agent, agentFolder, projectRoot } from "../core/environment.mjs";

const fakeDocker = fileURLToPath(new URL("./fixtures/fake-docker.mjs", import.meta.url));
const SECRET = "other-agent-test-secret-0123456789abcdef";
const REQUEST = "chatcmpl-11111111-2222-4333-8444-555555555555";
const CHAT = "b".repeat(32);
const OTHER = {
	...agent,
	name: "Other Agent",
	logName: "other-agent",
	chatModel: "other-agent-model",
	port: 8260,
	replyTimeoutMs: 1_140_000,
	sessionPrefix: "other-agent-",
	sandbox: { network: "10.91", prefix: "oa", bridgeContainer: "other-agent", runnerName: "other-agent-runner", runnerPort: 8262, piImage: "other-agent-pi:local", runTimeoutMs: 1_200_000 },
	settingPrefixes: { JUNIOR_SILVA_: "OTHER_AGENT_", JS_: "OA_" },
};
// Values that belong to the agent this test runs for, which the other agent must never get.
const { network, prefix, bridgeContainer, runnerName, piImage } = agent.sandbox;
const OWN_VALUES = [`${network}.`, `${prefix}-slot`, `${prefix}-run`, `${prefix}.run`, `${prefix}.slot`, bridgeContainer, runnerName, piImage, agent.sessionPrefix, agent.chatModel];

let root;
before(async () => {
	root = await mkdtemp(path.join(os.tmpdir(), "other-agent-"));
	for (const folder of ["core", "mcp", "review", "runner", "server", "services"]) await cp(path.join(projectRoot, "bridge", folder), path.join(root, "bridge", folder), { recursive: true });
	for (const folder of ["node_modules", "bridge/node_modules", "packages"]) await symlink(path.join(projectRoot, folder), path.join(root, folder));
	await cp(agentFolder, path.join(root, "agents", "other-agent"), { recursive: true });
	await writeFile(path.join(root, "agents", "other-agent", "profile.mjs"), `export default ${JSON.stringify(OTHER)};\n`);
});
after(() => rm(root, { recursive: true, force: true }));

function assertNoOwnValues(text) {
	for (const value of OWN_VALUES) assert.ok(!text.includes(value), `${value} is still there: ${text.slice(Math.max(0, text.indexOf(value) - 80), text.indexOf(value) + 80)}`);
}

test("the Docker command, the slots and the gateway use the other agent's names and network", () => {
	const script = `
		const { createSlotArgs, slotNetworkProblem } = await import("./bridge/runner/slots.mjs");
		const { containerName, piRunArgs, RUN_LABEL } = await import("./bridge/runner/docker-args.mjs");
		const { arrivedOnPiNetwork, gatewayAcceptsArrival, GATEWAY_PORT } = await import("./bridge/server/gateway.mjs");
		const { BUSY_TEXT, piAddress } = await import("./bridge/server/pi-executor.mjs");
		const run = { requestId: ${JSON.stringify(REQUEST)}, userHash: "a".repeat(32), chatHash: ${JSON.stringify(CHAT)}, slot: 2, provider: "google", model: "gemini-3.8-flash" };
		console.log(JSON.stringify({
			args: piRunArgs(run, { hostDataRoot: "/srv/data", image: "other-agent-pi:local", slots: 3, gatewayPort: GATEWAY_PORT }),
			name: containerName(run.requestId), label: RUN_LABEL, slot: createSlotArgs(2), address: piAddress(2), gatewayPort: GATEWAY_PORT, busy: BUSY_TEXT,
			own: [arrivedOnPiNetwork("10.91.1.2"), gatewayAcceptsArrival("::ffff:10.91.3.2")],
			others: ["${network}.1.2", "10x91.1.2", "110.91.1.2", "10.91.1.2.3"].map((address) => gatewayAcceptsArrival(address)),
			wrongSlot: slotNetworkProblem({ Driver: "bridge", Internal: true, Options: { "com.docker.network.bridge.gateway_mode_ipv4": "isolated" }, IPAM: { Config: [{ Subnet: "10.89.2.0/24" }] } }, 2),
		}));`;
	const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: root, env: { PATH: process.env.PATH, AGENT: "other-agent" }, encoding: "utf8", timeout: 30_000 });
	assert.equal(result.status, 0, result.stderr);
	const seen = JSON.parse(result.stdout);
	assertNoOwnValues(JSON.stringify({ ...seen, wrongSlot: "" }));
	const after = (flag) => seen.args[seen.args.indexOf(flag) + 1];
	assert.deepEqual([after("--network"), after("--ip"), after("--hostname"), after("--name"), after("--label"), after("--session-id")], ["oa-slot-2", "10.91.2.3", "oa-run", `oa-run-${REQUEST}`, "oa.run=1", `other-agent-${CHAT}`]);
	assert.ok(seen.args.includes("JS_GATEWAY_URL=http://10.91.2.2:8261"), "the gateway is on the port after the chat server's");
	assert.deepEqual([seen.name, seen.label, seen.address, seen.gatewayPort], [`oa-run-${REQUEST}`, "oa.run=1", "10.91.2.3", 8261]);
	assert.deepEqual(seen.slot.slice(-5), ["--subnet", "10.91.2.0/24", "--label", "oa.slot=1", "oa-slot-2"]);
	assert.equal(seen.busy, "Other Agent is busy with other requests right now. Please try again in a few minutes.");
	assert.deepEqual(seen.own, [true, true]);
	assert.deepEqual(seen.others, [false, false, false, false], "another agent's network is refused, and so is anything that only looks like its own");
	assert.equal(seen.wrongSlot, "its address range isn't 10.91.2.0/24");
});

test("the walls of a Pi container are the same for both agents", async () => {
	const script = `
		const { piRunArgs } = await import("./bridge/runner/docker-args.mjs");
		console.log(JSON.stringify(piRunArgs({ requestId: ${JSON.stringify(REQUEST)}, userHash: "a".repeat(32), chatHash: ${JSON.stringify(CHAT)}, slot: 2, provider: "google", model: "m" }, { hostDataRoot: "/srv/data", image: "same:local", slots: 3, gatewayPort: 1 })));`;
	const [own, other] = [[projectRoot, path.basename(agentFolder)], [root, "other-agent"]].map(([cwd, AGENT]) => {
		const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd, env: { PATH: process.env.PATH, AGENT }, encoding: "utf8", timeout: 30_000 });
		assert.equal(result.status, 0, result.stderr);
		return JSON.parse(result.stdout);
	});
	assert.equal(own.length, other.length);
	const named = new Set(["--name", "--label", "--network", "--ip", "--hostname", "--session-id"]);
	own.forEach((value, index) => {
		if (value === other[index]) return;
		assert.ok(named.has(own[index - 1]) || value.startsWith("JS_GATEWAY_URL="), `${own[index - 1]} ${value} differs from ${other[index]}`);
	});
});

test("the runner starts with the other agent's settings, and its health check finds it", async (t) => {
	const folder = await mkdtemp(path.join(os.tmpdir(), "other-agent-runner-"));
	const environment = { PATH: process.env.PATH, AGENT: "other-agent", OA_RUNNER_SECRET: SECRET, OA_HOST_DATA_ROOT: "/srv/data", OA_DOCKER_BIN: fakeDocker, DOCKER_HOST: `unix://${folder}/docker.sock`, JS_RUNNER_SECRET: "wrong" };
	const child = spawn(process.execPath, ["bridge/runner/server.mjs"], { cwd: root, env: environment, stdio: ["ignore", "pipe", "pipe"] });
	t.after(async () => {
		child.kill("SIGKILL");
		await rm(folder, { recursive: true, force: true });
	});
	let output = "";
	for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
	for (let tries = 0; tries < 200 && !output.includes("listening on") && child.exitCode === null; tries += 1) await delay(50);
	assert.match(output, /^\[other-agent-runner\] created oa-slot-1$/m);
	assert.match(output, /connected the bridge to oa-slot-3 at 10\.91\.3\.2/);
	assert.match(output, /listening on 0\.0\.0\.0:8262/);
	const calls = (await readFile(path.join(folder, "calls.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
	assert.deepEqual(calls.find((call) => call.command === "ps").args, ["-a", "--filter", "label=oa.run=1", "--format", "{{.Names}}"], "it only looks for its own containers");
	assert.ok(calls.some((call) => call.args[0] === "connect" && call.args.at(-1) === "other-agent"));
	assertNoOwnValues(output + JSON.stringify(calls));

	const health = (settings) => spawnSync(process.execPath, ["bridge/runner/health.mjs"], { cwd: root, env: { ...environment, ...settings }, encoding: "utf8", timeout: 20_000 }).status;
	assert.equal(health(), 0);
	assert.equal(health({ OA_RUNNER_SECRET: "not the secret" }), 1);
	assert.equal(health({ OA_RUNNER_PORT: "8263" }), 1, "nothing answers there");
});
