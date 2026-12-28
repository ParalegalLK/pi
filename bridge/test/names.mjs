// The names a shared test needs, for the agent it runs for (AGENT). Tests write each setting by Junior Silva's
// name, as the shared code does, and setting() gives the agent's own, such as DS_SLOTS for JS_SLOTS. This reads the
// profile itself and not through core/environment.mjs, because tests set the data folder before they load that.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgent } from "../core/agent.mjs";

export const { folder: agentFolder, profile } = loadAgent(process.env.AGENT?.trim(), fileURLToPath(new URL("../../agents", import.meta.url)));
export const { network, prefix, bridgeContainer, runnerName, runnerPort, piImage } = profile.sandbox;

export function setting(name) {
	const start = Object.keys(profile.settingPrefixes).find((prefix) => name.startsWith(prefix));
	return profile.settingNames[name] ?? (start ? profile.settingPrefixes[start] + name.slice(start.length) : name);
}

// The same for a whole list of settings: { JS_SLOTS: "2" } becomes { DS_SLOTS: "2" }.
export const named = (settings) => Object.fromEntries(Object.entries(settings).map(([name, value]) => [setting(name), value]));

// For a test of Junior Silva's own chat endpoint or tools inside a shared file. Other agents have their own tests for
// theirs, in agents/<agent>/test.
export const JUNIOR_SILVA_ONLY = { skip: path.basename(agentFolder) === "junior-silva" ? false : "it tests Junior Silva's own chat endpoint or tools" };
