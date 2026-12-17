import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgent } from "./agent.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function loadDotEnv(filename) {
	let text;
	try { text = readFileSync(filename, "utf8"); } catch { return; }
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const separator = line.indexOf("=");
		if (separator < 1) continue;
		const name = line.slice(0, separator).trim();
		let value = line.slice(separator + 1).trim();
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
		if (!(name in process.env)) process.env[name] = value;
	}
}

loadDotEnv(path.join(projectRoot, ".env"));

// Which agent this is (AGENT in .env), with its names and texts (agents/<agent>/profile.mjs).
export const { folder: agentFolder, profile: agent } = loadAgent(process.env.AGENT?.trim(), path.join(projectRoot, "agents"));

// The shared code asks for every setting by Junior Silva's name, such as JS_SLOTS. This gives the name the
// agent's own .env uses, such as DS_SLOTS, so no server has to rename its settings. The profile says how:
// settingNames for single names, then settingPrefixes for all names that start the same way.
export function settingName(name, { settingNames = {}, settingPrefixes = {} } = agent) {
	if (Object.hasOwn(settingNames, name)) return settingNames[name];
	const prefix = Object.keys(settingPrefixes).find((start) => name.startsWith(start));
	return prefix ? `${settingPrefixes[prefix]}${name.slice(prefix.length)}` : name;
}

export function env(name, fallback = "") { return process.env[settingName(name)]?.trim() || fallback; }
export function requiredEnv(name) {
	const value = env(name);
	if (!value) throw new Error(`${settingName(name)} is not configured in .env`);
	return value;
}
export function booleanEnv(name, fallback = false) {
	const value = env(name);
	if (!value) return fallback;
	return /^(?:1|true|yes|on)$/i.test(value);
}

export const dataRoot = path.resolve(env("JUNIOR_SILVA_DATA_ROOT", path.join(projectRoot, "bridge")));
export const artifactsRoot = path.resolve(env("JUNIOR_SILVA_ARTIFACT_ROOT", path.join(dataRoot, "artifacts")));
export const uploadsRoot = path.resolve(env("JUNIOR_SILVA_UPLOAD_ROOT", path.join(dataRoot, "uploads")));
export const workspaceRoot = path.resolve(env("JUNIOR_SILVA_WORKSPACE_ROOT", path.join(dataRoot, "workspace")));

export { projectRoot };
