// The runner container's Docker health check: asks the runner for its health, with its own secret.
import { agent, env } from "../core/environment.mjs";

const port = env("JS_RUNNER_PORT", String(agent.sandbox.runnerPort));
const headers = { authorization: `Bearer ${env("JS_RUNNER_SECRET")}` };
const healthy = await fetch(`http://127.0.0.1:${port}/health`, { headers }).then((response) => response.ok, () => false);
process.exit(healthy ? 0 : 1);
