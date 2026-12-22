// Isolation check (scripts/js-isolation-check.sh): tells the check which agent it is testing. It runs inside a
// container of the running stack, the bridge or the runner, and prints that agent's names, ports and network
// from its profile, so the check itself holds no agent's names. It never prints a setting's value. Each line is
//   name <variable in the check> <value>
//   setting <the shared code's name> <the name this agent's .env uses>, such as JS_SLOTS DS_SLOTS
//   extension-file <path in the Pi image>, a file the agent's Pi extensions import (its profile's extensionFiles)
//
//   docker exec -i <container> node --input-type=module - < agent-names.mjs
const { agent, agentFolder, settingName } = await import("/app/bridge/core/environment.mjs");

const { bridgeContainer, network, piImage, prefix, runnerName, runnerPort } = agent.sandbox;
const names = {
	BRIDGE: bridgeContainer,
	RUNNER: runnerName,
	PI_IMAGE: piImage,
	PREFIX: prefix,
	NETWORK: network,
	CHAT_PORT: agent.port,
	RUNNER_PORT: runnerPort,
	CHAT_MODEL: agent.chatModel,
	SESSION_PREFIX: agent.sessionPrefix,
};
const settings = [
	"JS_ALLOWED_MODELS", "JS_GATEWAY_PORT", "JS_IDENTITY_SECRET", "JS_LINK_TTL_HOURS", "JS_MODEL_UPSTREAM",
	"JS_PI_IMAGE", "JS_RUNNER_SECRET", "JS_SLOTS", "JUNIOR_SILVA_API_KEY",
];

// The check puts these into commands, so only plain characters are allowed.
function line(...words) {
	for (const word of words) if (!/^[A-Za-z0-9._:/-]+$/.test(String(word))) throw new Error(`"${word}" in the agent's profile isn't a plain name`);
	console.log(words.join(" "));
}
for (const [name, value] of Object.entries(names)) line("name", name, value);
for (const name of settings) line("setting", name, settingName(name));
for (const file of agent.extensionFiles ?? []) line("extension-file", "-", `app/agents/${agentFolder.split("/").at(-1)}/${file}`);
