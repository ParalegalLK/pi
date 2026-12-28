// Sorts the files of the agent an image is built for (Dockerfile, stage "agent"). AGENT names the agent, and a
// missing or unknown one stops the build. This is the only build step that sees agents/, and each image copies
// only its own folder from here, so no image can get another agent's files:
//   <out>/pi        for the Pi sandbox: the hosted extensions the profile names and the files they import, the
//                   agent's skills, .pi/mcp.json, and deploy/agent-settings.sh, which pi-entrypoint.sh reads
//   <out>/bridge    for the bridge: the agent's whole folder, and .pi/mcp.json
//   <out>/runner    for the runner: the profile only
//   <out>/software  the extra packages of the Pi and bridge images, which deploy/agent-software.sh installs
//
//   AGENT=<agent> node deploy/agent-files.mjs <out>
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { agent, agentFolder, settingName } from "../bridge/core/environment.mjs";

const out = path.resolve(process.argv[2]);
const name = path.basename(agentFolder);
const copy = (from, to) => cpSync(path.join(agentFolder, from), path.join(out, to), { recursive: true });

// These become shell values and file names, so only plain characters are allowed, and no "..".
function plain(value) {
	if (!/^(?!\.+$)[A-Za-z0-9._-]+$/.test(value)) throw new Error(`The profile of ${name} has "${value}", which must be plain letters, numbers, dots, dashes and underscores.`);
	return value;
}

// A package for the Pi or the bridge image: a Debian name, or a Python name with its exact version, so a later
// build gets the same. Python's extras, such as markitdown[pptx], are allowed.
function packages(list, pattern, kind) {
	for (const item of list) if (!pattern.test(item)) throw new Error(`The profile of ${name} has the ${kind} package "${item}", which isn't written the right way.`);
	return list.map((item) => `${item}\n`).join("");
}
const DEBIAN = /^[a-z0-9][a-z0-9+.-]+$/;
const PYTHON = /^[A-Za-z0-9._-]+(?:\[[a-z0-9,]+\])?==[0-9][A-Za-z0-9.]*$/;
const PYTHON_NAME = /^[A-Za-z0-9._-]+$/;
const shellList = (variable, items) => `${variable}=(${items.length ? `\n${items.map((item) => `\t${item}`).join("\n")}\n` : ""})`;

copy(".", `bridge/agents/${name}`);
copy("profile.mjs", `runner/agents/${name}/profile.mjs`);
// Made here first, so the image keeps normal rights on this folder and not those of the builder's checkout.
mkdirSync(path.join(out, "pi", ".agents", "skills"), { recursive: true });
if (existsSync(path.join(agentFolder, "skills"))) copy("skills", "pi/.agents/skills");
for (const file of agent.extensions) copy(`extensions/${plain(file)}`, `pi/agents/${name}/extensions/${file}`);
for (const file of agent.extensionFiles) copy(file.split("/").map(plain).join("/"), `pi/agents/${name}/${file}`);
// Pi starts this launcher for the agent's tools. In the Pi sandbox it only passes the calls on to the bridge.
const { name: serverName, description } = agent.toolServer;
const toolSettings = `${JSON.stringify({ mcpServers: { [plain(serverName)]: { command: "node", args: ["bridge/mcp/launcher.mjs"], cwd: ".", exposure: "direct", timeout: 1200, description } } }, null, "\t")}\n`;
for (const image of ["pi", "bridge"]) {
	mkdirSync(path.join(out, image, ".pi"), { recursive: true });
	writeFileSync(path.join(out, image, ".pi", "mcp.json"), toolSettings);
	const { apt, pip, pipRemove } = agent.software[image];
	mkdirSync(path.join(out, "software", image), { recursive: true });
	writeFileSync(path.join(out, "software", image, "apt.txt"), packages(apt, DEBIAN, "Debian"));
	writeFileSync(path.join(out, "software", image, "pip-remove.txt"), packages(pipRemove, PYTHON_NAME, "Python"));
	writeFileSync(path.join(out, "software", image, "pip.txt"), packages(pip, PYTHON, "Python"));
}
mkdirSync(path.join(out, "pi", "deploy"), { recursive: true });
writeFileSync(path.join(out, "pi", "deploy", "agent-settings.sh"), `# Written by deploy/agent-files.mjs when the image is built, from agents/${name}/profile.mjs.
# The first two numbers of the agent's slot networks.
AGENT_NETWORK=${plain(agent.sandbox.network)}
# The setting that tells Pi and its tools where this message's folder is.
AGENT_WORKSPACE_SETTING=${plain(settingName("JUNIOR_SILVA_WORKSPACE_ROOT"))}
# The hosted extensions, in the order Pi loads them.
${shellList("AGENT_EXTENSIONS", agent.extensions.map((file) => `/app/agents/${plain(name)}/extensions/${file}`))}
# The only skills, in their order, and Pi's only built-in extensions. Empty: Pi chooses by itself.
${shellList("AGENT_SKILLS", agent.skills.map((skill) => `/app/.agents/skills/${plain(skill)}/SKILL.md`))}
${shellList("AGENT_BUILT_IN_EXTENSIONS", agent.builtInExtensions.map(plain))}
`);
