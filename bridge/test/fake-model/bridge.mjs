// Test only: starts the real bridge, which starts real Pi. Pi calls the bridge's model proxy with its run
// token, and the proxy calls a fake model instead of the real one, with a stand-in for the real key.
import { spawn } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const serverPath = fileURLToPath(new URL("../../server/openai.mjs", import.meta.url));
// Stands in for a provider's real key, which only the bridge's model proxy holds.
export const PROXY_REAL_KEY = "real-key-for-tests";
export const TEST_MODEL = "claude-sonnet-5-5";
export const GEMINI_TEST_MODEL = "gemini-3.8-flash";
// The settings that run the test bridge with Gemini instead of Claude (P3.17).
export const GEMINI_SETTINGS = { PI_PROVIDER: "google", PI_MODEL: GEMINI_TEST_MODEL, GEMINI_API_KEY: PROXY_REAL_KEY, ANTHROPIC_API_KEY: "" };
export const GPT_TEST_MODEL = "gpt-6.1-sol";
// And with GPT.
export const GPT_SETTINGS = { PI_PROVIDER: "openai", PI_MODEL: GPT_TEST_MODEL, OPENAI_API_KEY: PROXY_REAL_KEY, ANTHROPIC_API_KEY: "" };
const API_KEY = "test-junior-silva-key";
const USER = "aaaaaaaaaaaaaaaaaaaaaa40";
const IDENTITY_SECRET = "test-identity-secret";

export async function startBridgeWithFakeModel(fakeModelUrl, { environment: overrides = {} } = {}) {
	const root = await mkdtemp(path.join(os.tmpdir(), "junior-silva-fake-model-"));
	// The shared settings folder each run's own folder copies from.
	const agentDir = path.join(root, "pi-agent");
	await mkdir(agentDir, { recursive: true });
	// Cache warming would make extra model calls in the background.
	await writeFile(path.join(agentDir, "settings.json"), `${JSON.stringify({ cacheWarming: "off" })}\n`);
	// Below 32768, where Linux takes the ports for outgoing connections from. One of those could be in use.
	const port = 20000 + Math.floor(Math.random() * 12000);
	const environment = {
		...process.env,
		JUNIOR_SILVA_API_KEY: API_KEY,
		JS_IDENTITY_SECRET: IDENTITY_SECRET,
		JUNIOR_SILVA_ARTIFACT_SECRET: "test-artifact-secret",
		JS_NATIVE_DEV: "",
		JUNIOR_SILVA_BIND_HOST: "127.0.0.1",
		JUNIOR_SILVA_PORT: String(port),
		JUNIOR_SILVA_PUBLIC_URL: `http://127.0.0.1:${port}`,
		JUNIOR_SILVA_DATA_ROOT: root,
		JUNIOR_SILVA_ARTIFACT_ROOT: path.join(root, "artifacts"),
		PI_CODING_AGENT_DIR: agentDir,
		PI_PROVIDER: "anthropic",
		PI_MODEL: TEST_MODEL,
		// Pi as a process here, as before P3. container-runs.test.mjs tests the container way.
		JS_PI_EXECUTOR: "local",
		JS_ALLOW_LOCAL_PI: "1",
		ANTHROPIC_API_KEY: PROXY_REAL_KEY,
		JS_MODEL_UPSTREAM: fakeModelUrl,
		// Today's Thoughts box unless a test asks for the model's thinking. Set here, so a developer's
		// pi/.env can't change it.
		JS_THINKING_DISPLAY: "fixed",
		...overrides,
	};
	delete environment.PI_THINKING;
	const child = spawn(process.execPath, [serverPath], { env: environment, stdio: ["ignore", "pipe", "pipe"] });
	const bridge = { port, root, child, log: "" };
	child.stderr.on("data", (chunk) => { bridge.log += chunk; });
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			// Left running, it would keep the whole test run from ending.
			child.kill("SIGKILL");
			reject(new Error(`The bridge did not start in time: ${bridge.log}`));
		}, 15_000);
		child.stdout.on("data", (chunk) => {
			bridge.log += chunk;
			if (String(chunk).includes("listening")) {
				clearTimeout(timer);
				resolve();
			}
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			reject(new Error(`The bridge exited early with code ${code}: ${bridge.log}`));
		});
	});
	bridge.close = async () => {
		child.kill("SIGKILL");
		await rm(root, { recursive: true, force: true });
	};
	return bridge;
}

// headers adds to LibreChat's own, for example the picker's X-Pi-Model and X-Pi-Thinking (P3.18).
export function send(bridge, chatId, text, { stream = false, signal, headers = {} } = {}) {
	return fetch(`http://127.0.0.1:${bridge.port}/v1/chat/completions`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}`, "x-librechat-user-id": USER, "x-librechat-conversation-id": chatId, ...headers },
		body: JSON.stringify({ user: USER, stream, messages: [{ role: "user", content: text }] }),
		signal,
	});
}

export async function ask(bridge, chatId, text, options = {}) {
	const response = await send(bridge, chatId, text, options);
	const body = await response.json();
	return { status: response.status, answer: body.choices?.[0]?.message?.content ?? "", error: body.error?.message };
}

// The streamed answer, and the text of LibreChat's Thoughts box (reasoning_content).
export async function askStreaming(bridge, chatId, text) {
	const response = await send(bridge, chatId, text, { stream: true });
	let answer = "";
	let thoughts = "";
	for (const line of (await response.text()).split("\n")) {
		if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
		const delta = JSON.parse(line.slice(6)).choices?.[0]?.delta ?? {};
		answer += delta.content ?? "";
		thoughts += delta.reasoning_content ?? "";
	}
	return { status: response.status, answer, thoughts };
}

// Puts a file in a chat's published files, as the publish tool does, and returns a link to it the way a
// model broke links in its answers: with no "?exp=", so its signature can't be checked either. The
// folder names follow resolveChatScope (core/chat-scope.mjs).
export async function brokenDownloadLink(bridge, chatId, name, content) {
	const hash = (...parts) => createHmac("sha256", IDENTITY_SECRET).update(parts.join("\0")).digest("hex").slice(0, 32);
	const userHash = hash("user", USER);
	const chatHash = hash("chat", USER, chatId);
	const operationId = `artifact-${randomUUID()}`;
	const folder = path.join(bridge.root, "users", userHash, "chats", chatHash, "artifacts", operationId);
	await mkdir(folder, { recursive: true });
	await writeFile(path.join(folder, name), content);
	return `http://127.0.0.1:${bridge.port}/files/${"0".repeat(64)}/${userHash}/${chatHash}/${operationId}/${encodeURIComponent(name)}`;
}

// Pi and its tool launcher, started by this bridge. Both carry the bridge's data folder and a run token in
// their settings. The bridge carries the same data folder but never a run token, so it isn't counted.
export function piProcesses(bridge) {
	const marker = `JUNIOR_SILVA_DATA_ROOT=${bridge.root}\0`;
	return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).filter((pid) => {
		try {
			const environment = readFileSync(`/proc/${pid}/environ`, "utf8");
			const state = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0];
			return environment.includes(marker) && environment.includes("\0JS_RUN_TOKEN=") && state !== "Z";
		} catch {
			return false;
		}
	});
}

// One process's settings, as name/value pairs.
export function processSettings(pid) {
	return Object.fromEntries(readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean).map((entry) => {
		const split = entry.indexOf("=");
		return [entry.slice(0, split), entry.slice(split + 1)];
	}));
}
