// Who Junior De Saram is: the names and numbers that differ between the agents. agents/junior-silva/profile.mjs
// explains each field. Plain values only: no imports, no settings from .env and no secrets.
export default {
	name: "Junior De Saram",
	initials: "JDS",
	logName: "junior-de-saram",
	usageProduct: "junior-de-saram",
	chatModel: "junior-de-saram-pi",
	port: 8160,
	// 20 minutes.
	replyTimeoutMs: 1_200_000,
	// Older chats are found by it, so it must not change.
	sessionPrefix: "junior-de-saram-",
	sandbox: {
		network: "10.90",
		prefix: "ds",
		bridgeContainer: "junior-de-saram",
		runnerName: "junior-de-saram-runner",
		runnerPort: 8162,
		piImage: "junior-de-saram-pi:local",
		runTimeoutMs: 1_260_000,
	},
	errorType: "server_error",
	toolServer: {
		// Older chats hold tool names with it, such as mcp__de_saram_legal__firm_research, so it must not change.
		name: "de-saram-legal",
		description: "De Saram firm research, direct indexed source retrieval, private drafting precedents, public search and completed document publication/previews.",
		info: { name: "de-saram-legal", version: "0.2.0" },
	},
	// The first one holds his instructions.
	extensions: ["junior-de-saram-context.ts", "junior-de-saram-scope-guard.ts", "de-saram-delivery.ts"],
	extensionFiles: ["core/tool-safety.mjs", "core/citations.mjs", "core/source-citations.mjs", "core/preview-delivery.mjs"],
	skills: ["de-saram-legal-final-answer", "de-saram-source-retrieval", "de-saram-legal-drafting", "de-saram-legal-review", "pdf", "pptx", "xlsx", "docx"],
	builtInExtensions: ["mcp"],
	software: {
		pi: {
			apt: ["ghostscript", "fonts-dejavu", "fonts-liberation", "fonts-noto-core"],
			pip: ["PyMuPDF==1.26.6"],
			pipRemove: [],
		},
		bridge: {
			apt: ["python-is-python3", "libreoffice-calc", "ghostscript", "fonts-dejavu", "fonts-liberation", "fonts-noto-core"],
			pip: [
				"python-docx==1.2.0", "python-pptx==1.0.2", "openpyxl==3.1.5", "pandas==2.3.3", "pypdf==6.1.3", "pdfplumber==0.11.7", "reportlab==4.4.4",
				"pillow==12.0.0", "defusedxml==0.7.1", "lxml==6.0.2", "pdf2image==1.17.0", "markitdown[pptx]==0.1.3", "PyMuPDF==1.26.6", "pdf2docx==0.5.8",
			],
			// bayoo-docx is a changed python-docx that only Junior Silva's review uses. Both can't be installed.
			pipRemove: ["bayoo-docx", "python-docx", "pymupdf4llm", "pymupdf_layout"],
		},
	},
	cliExtensions: [],
	// His .env has names of its own, such as DS_SLOTS and JUNIOR_DE_SARAM_API_KEY.
	// The shared document parser client (bridge/core/document-text.mjs) reads his parser by the names his .env has always
	// used, so his live settings stay as they are (O5.3).
	settingNames: {
		JUNIOR_SILVA_PARSER_URL: "DESARAM_PARSER_URL",
		JUNIOR_SILVA_PARSER_KEY: "DESARAM_PARSER_KEY",
		JUNIOR_SILVA_PARSER_TIMEOUT_MS: "DESARAM_PARSER_TIMEOUT_MS",
		JUNIOR_SILVA_PARSER_POLL_MS: "DESARAM_PARSER_POLL_MS",
	},
	settingPrefixes: { JUNIOR_SILVA_: "JUNIOR_DE_SARAM_", JS_: "DS_" },
};
