// Sorts the files of the agent an image is built for (Dockerfile, stage "agent"). AGENT names the agent, and a
// missing or unknown one stops the build. This is the only build step that sees agents/, and each image copies
// only its own folder from here, so no image can get another agent's files:
//   <out>/pi      for the Pi sandbox: the hosted extensions the profile names, the agent's skills, and
//                 deploy/agent-settings.sh, which pi-entrypoint.sh reads
//   <out>/bridge  for the bridge: the agent's whole folder
//   <out>/runner  for the runner: the profile only
//
//   AGENT=<agent> node deploy/agent-files.mjs <out>
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { agent, agentFolder, settingName } from "../bridge/core/environment.mjs";

const out = path.resolve(process.argv[2]);
const name = path.basename(agentFolder);
const copy = (from, to) => cpSync(path.join(agentFolder, from), path.join(out, to), { recursive: true });

// These become shell values, so only plain characters are allowed.
function plain(value) {
	if (!/^[A-Za-z0-9._-]+$/.test(value)) throw new Error(`The profile of ${name} has "${value}", which must be plain letters, numbers, dots, dashes and underscores.`);
	return value;
}

copy(".", `bridge/agents/${name}`);
copy("profile.mjs", `runner/agents/${name}/profile.mjs`);
// Made here first, so the image keeps normal rights on this folder and not those of the builder's checkout.
mkdirSync(path.join(out, "pi", ".agents", "skills"), { recursive: true });
copy("skills", "pi/.agents/skills");
for (const file of agent.extensions) copy(`extensions/${plain(file)}`, `pi/agents/${name}/extensions/${file}`);
mkdirSync(path.join(out, "pi", "deploy"), { recursive: true });
writeFileSync(path.join(out, "pi", "deploy", "agent-settings.sh"), `# Written by deploy/agent-files.mjs when the image is built, from agents/${name}/profile.mjs.
# The first two numbers of the agent's slot networks.
AGENT_NETWORK=${plain(agent.sandbox.network)}
# The setting that tells Pi and its tools where this message's folder is.
AGENT_WORKSPACE_SETTING=${plain(settingName("JUNIOR_SILVA_WORKSPACE_ROOT"))}
# The hosted extensions, in the order Pi loads them.
AGENT_EXTENSIONS=(
${agent.extensions.map((file) => `	/app/agents/${plain(name)}/extensions/${file}`).join("\n")}
)
`);
