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
	// The model name LibreChat calls, and the chat server's port. The tool gateway uses the next port. These
	// and the numbers below are what is used when .env says nothing else.
	chatModel: "junior-silva-v2",
	port: 8126,
	// How long one reply may take: 45 minutes.
	replyTimeoutMs: 2_700_000,
	// The start of Pi's session names. Older chats are found by it, so it must not change.
	sessionPrefix: "junior-silva-v2-",
	// Where the bridge, the runner and the Pi containers live. No two agents may share a network, a prefix or a
	// name, so both can run on one machine. The limits and the walls of a Pi container are not set here: they
	// are the same for every agent (bridge/runner/docker-args.mjs).
	sandbox: {
		// The first two numbers of the slot networks: slot 1 is 10.89.1.x.
		network: "10.89",
		// The start of Docker names and labels: js-slot-1, js-run-<request>.
		prefix: "js",
		bridgeContainer: "junior-silva-v2",
		runnerName: "junior-silva-runner",
		runnerPort: 8128,
		piImage: "junior-silva-pi:local",
		// 46 minutes: a minute more than replyTimeoutMs, so the bridge always ends a reply first.
		runTimeoutMs: 2_760_000,
	},
	// The type in an error answer to LibreChat.
	errorType: "junior_silva_error",
	// The tool server. Its tools are in tools/index.mjs.
	toolServer: {
		// Its name in Pi's settings (.pi/mcp.json in the images). The AI sees it in every tool's name, such as
		// mcp__junior_silva_legal__web_page_read, and older chats hold those names, so it must not change.
		name: "junior-silva-legal",
		description: "Independent tools for Sri Lankan legal research, source-anchored native document review, native drafting, and English/Sinhala/Tamil translation.",
		// How it introduces itself to Pi.
		info: { name: "junior-silva-legal-services", version: "2.1.0" },
		instructions: "Independent specialist tools for Sri Lankan legal research, source-anchored native document review, native legal drafting, translation, and legal artifacts. Select tools from their capability descriptions; no fixed workflow is imposed.",
	},
	// The Pi extensions in extensions/, in the order Pi loads them. Their texts make up the system prompt, so
	// the order matters. Only these go into the Pi sandbox image (deploy/agent-files.mjs).
	extensions: [
		"junior-silva-legal-context.ts",
		"junior-silva-scope-guard.ts",
		"legal-research-citation-delivery.ts",
		"librechat-preview-delivery.ts",
	],
	// Plain files of this folder that the extensions import. They go into the Pi sandbox image too.
	extensionFiles: [],
	// The skills Pi offers the AI, in this order, and no others. Left empty, Pi finds every skill in the image by
	// itself: the shared ones, and the ones in skills/.
	skills: [],
	// Pi's own built-in extensions, by name, and no others. Left empty, Pi uses its usual ones.
	builtInExtensions: [],
	// Software only this agent needs, on top of what is in every image (Dockerfile): Debian packages, and Python
	// packages with their versions. pipRemove takes shared Python packages out first.
	software: {
		pi: { apt: [], pip: [], pipRemove: [] },
		bridge: { apt: [], pip: [], pipRemove: [] },
	},
	// One more for the native CLI on a developer's machine.
	cliExtensions: ["junior-silva-local-trace.ts"],
	// The scope extension's own answers carry this type, and reach the user in place of the AI's.
	scopeMessageType: "junior-silva-scope",
	// The shared code already asks for settings by the names in Junior Silva's .env, so none has another name
	// here. See settingName() in bridge/core/environment.mjs.
	settingNames: {},
	settingPrefixes: {},
};
