// The bridge container's Docker health check: the chat server answers on its own port.
import { agent, env } from "../core/environment.mjs";

const port = env("JUNIOR_SILVA_PORT", String(agent.port));
const healthy = await fetch(`http://127.0.0.1:${port}/health`).then((response) => response.ok, () => false);
process.exit(healthy ? 0 : 1);
