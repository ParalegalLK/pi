// Who Junior Silva is: the names and texts that differ between the agents. The shared code in bridge/ reads
// them from here (core/environment.mjs loads the profile that AGENT names). Plain values only: no imports,
// no settings from .env and no secrets.
export default {
	// The name users see in messages and in Word comments.
	name: "Junior Silva",
	initials: "JS",
	// The start of every log line.
	logName: "junior-silva-v2",
	// The product name in the token usage records. The billing knows it, so it must not change.
	usageProduct: "junior-silva",
	// The type in an error answer to LibreChat.
	errorType: "junior_silva_error",
	// How the tool server introduces itself to Pi. Its tools are in tools/index.mjs.
	toolServer: {
		info: { name: "junior-silva-legal-services", version: "2.1.0" },
		instructions: "Independent specialist tools for Sri Lankan legal research, source-anchored native document review, native legal drafting, translation, and legal artifacts. Select tools from their capability descriptions; no fixed workflow is imposed.",
	},
	// The Pi extensions in extensions/, in the order Pi loads them. Their texts make up the system prompt, so
	// the order matters. deploy/pi-entrypoint.sh names the same four for the Pi sandbox.
	extensions: [
		"junior-silva-legal-context.ts",
		"junior-silva-scope-guard.ts",
		"legal-research-citation-delivery.ts",
		"librechat-preview-delivery.ts",
	],
	// One more for the native CLI on a developer's machine.
	cliExtensions: ["junior-silva-local-trace.ts"],
	// The scope extension's own answers carry this type, and reach the user in place of the AI's.
	scopeMessageType: "junior-silva-scope",
	// The shared code already asks for settings by the names in Junior Silva's .env, so none has another name
	// here. See settingName() in bridge/core/environment.mjs.
	settingNames: {},
	settingPrefixes: {},
};
