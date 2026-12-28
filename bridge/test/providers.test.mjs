// The AI providers are named in four places that can't share one list: the model proxy, the gateway's routes, the
// runner, which holds none of the bridge's code, and Pi's start-up script. These tests keep them the same.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { projectRoot } from "../core/environment.mjs";
import { piRunArgs } from "../runner/docker-args.mjs";
import { modelCallRoute } from "../server/gateway.mjs";
import { MODEL_PROVIDERS } from "../server/model-proxy.mjs";

const providers = Object.keys(MODEL_PROVIDERS);
// One call Pi makes to each provider.
const ROUTES = { anthropic: "/v1/messages?beta=true", google: "/models/gemini-3.8-flash:streamGenerateContent?alt=sse", openai: "/responses" };

test("the gateway has a route for each provider, and the runner starts Pi with each", () => {
	assert.deepEqual(Object.keys(ROUTES).sort(), [...providers].sort());
	const run = { requestId: "chatcmpl-11111111-2222-4333-8444-555555555555", userHash: "a".repeat(32), chatHash: "b".repeat(32), slot: 1, model: "some-model" };
	for (const provider of providers) {
		assert.equal(modelCallRoute("POST", `/model/${provider}${ROUTES[provider]}`)?.provider, provider);
		const args = piRunArgs({ ...run, provider }, { hostDataRoot: "/srv/data", image: "pi:local", slots: 1, gatewayPort: 8127 });
		assert.equal(args[args.indexOf("--provider") + 1], provider);
	}
});

const script = (() => {
	try {
		return readFileSync(path.join(projectRoot, "deploy", "pi-entrypoint.sh"), "utf8");
	} catch {
		return undefined;
	}
})();

test("Pi's start-up script points each provider at the bridge, with the run token as its key", { skip: script ? false : "the bridge image doesn't hold deploy/" }, () => {
	const written = JSON.parse(/^printf '(\{"providers".*\})\\n'/m.exec(script)[1].replaceAll("%s", "BRIDGE"));
	assert.deepEqual(written.providers, Object.fromEntries(providers.map((provider) => [provider, { baseUrl: `BRIDGE/model/${provider}`, apiKey: "$JS_RUN_TOKEN" }])));
});
