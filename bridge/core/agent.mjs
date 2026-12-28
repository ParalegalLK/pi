import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const load = createRequire(import.meta.url);

// The agents this copy holds: every folder in agents/ with a profile. The images hold only their own agent's.
function installedAgents(agentsRoot) {
	if (!existsSync(agentsRoot)) return [];
	return readdirSync(agentsRoot).filter((name) => existsSync(path.join(agentsRoot, name, "profile.mjs"))).sort();
}

/** The agent that AGENT names: its folder and its profile. Throws, with what to fix, when there is none. */
export function loadAgent(name, agentsRoot) {
	const installed = installedAgents(agentsRoot);
	const choices = installed.length ? installed.join(" or ") : "missing, because there is no agent folder here";
	if (!name) throw new Error(`AGENT is not configured in .env. It says which agent this is. Here it can be ${choices}.`);
	if (!installed.includes(name)) throw new Error(`AGENT is "${name}" in .env, but there is no such agent here. It can be ${choices}. If the name is right, build the images again for that agent.`);
	const folder = path.join(agentsRoot, name);
	return { folder, profile: load(path.join(folder, "profile.mjs")).default };
}
