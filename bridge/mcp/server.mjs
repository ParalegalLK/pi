#!/usr/bin/env node
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import { currentChat } from "../core/chat-scope.mjs";
import { agent, agentFolder } from "../core/environment.mjs";

// The tools of the agent this server runs (AGENT in .env). An agent whose results have another form than the one
// below brings its own toolResult(name, output).
const { tools, handlers, toolResult = standardResult } = await import(pathToFileURL(path.join(agentFolder, "tools", "index.mjs")).href);

export const mcpTools = tools;

function publicArtifact(artifact) {
	if (!artifact || typeof artifact !== "object" || Array.isArray(artifact)) return undefined;
	const value = artifact;
	const result = {};
	for (const key of ["name", "media_type", "download_url"]) {
		if (typeof value[key] === "string" && value[key]) result[key] = value[key];
	}
	return Object.keys(result).length ? result : undefined;
}

// A completed multi-document review includes full renderer HTML for the
// LibreChat extension. It belongs in structuredContent, not in the model-facing
// text result: embedding it there exceeds Pi's 50 KB tool-result limit and
// prevents Pi from seeing the download links.
export function compactToolResult(toolName, output) {
	if (toolName !== "review_finalize_document" || !output || typeof output !== "object" || Array.isArray(output) || output.completion !== "review-artifacts-ready") return output;
	const reviews = Array.isArray(output.reviews) ? output.reviews.flatMap((review) => {
		if (!review || typeof review !== "object" || Array.isArray(review)) return [];
		const row = {
			target_id: typeof review.target_id === "string" ? review.target_id : undefined,
			source_filename: typeof review.source_filename === "string" ? review.source_filename : undefined,
			reviewed_docx: publicArtifact(review.reviewed_docx),
			review_markdown: publicArtifact(review.review_markdown),
			annotation_coverage: review.annotation_coverage && typeof review.annotation_coverage === "object" ? review.annotation_coverage : undefined,
		};
		return [Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined))];
	}) : [];
	return {
		operation_id: typeof output.operation_id === "string" ? output.operation_id : undefined,
		completion: output.completion,
		reviews,
		reviewed_docx: publicArtifact(output.reviewed_docx),
		review_markdown: publicArtifact(output.review_markdown),
		instruction: "Review artifacts are ready. The user-facing response automatically receives their protected download links and LibreChat previews. Summarize the source-grounded findings without exposing internal paths.",
	};
}

function standardResult(name, output) {
	return { content: [{ type: "text", text: JSON.stringify(compactToolResult(name, output), null, 2) }], structuredContent: output };
}

function progressReporter(token, onProgress) {
	let progress = 0;
	return (message) => {
		if (token === undefined || token === null || !message) return;
		progress += 1;
		onProgress({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress, message: String(message).replace(/\s+/g, " ").slice(0, 500) } });
	};
}

export async function dispatchMcpRequest(message, { onProgress = () => {} } = {}) {
	const response = (result) => ({ jsonrpc: "2.0", id: message.id, result });
	const rpcError = (code, errorMessage) => ({ jsonrpc: "2.0", id: message.id, error: { code, message: errorMessage } });
	if (message.method === "initialize") return response({ protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: agent.toolServer.info, instructions: agent.toolServer.instructions });
	if (message.method === "notifications/initialized") return undefined;
	if (message.method === "ping") return response({});
	if (message.method === "tools/list") return response({ tools });
	if (message.method === "resources/list") return response({ resources: [] });
	if (message.method === "resources/templates/list") return response({ resourceTemplates: [] });
	if (message.method === "prompts/list") return response({ prompts: [] });
	if (message.method === "tools/call") {
		const handler = handlers.get(message.params?.name);
		if (!handler) return rpcError(-32602, `Unknown tool: ${message.params?.name}`);
		try {
			currentChat(); // A tool call with no chat is refused, so tools can rely on having one.
			const toolProgress = progressReporter(message.params?._meta?.progressToken, onProgress);
			const output = await handler(message.params?.arguments || {}, { onProgress: toolProgress });
			return response(toolResult(message.params.name, output));
		}
		catch (caught) { return response({ content: [{ type: "text", text: caught instanceof Error ? caught.message : String(caught) }], isError: true }); }
	}
	if (message.id !== undefined) return rpcError(-32601, `Method not found: ${message.method}`);
	return undefined;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
	const lines = readline.createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
	lines.on("line", (line) => {
		if (!line.trim()) return;
		try { void dispatchMcpRequest(JSON.parse(line), { onProgress: send }).then((value) => { if (value) send(value); }); } catch (caught) { console.error(caught instanceof Error ? caught.message : String(caught)); }
	});
}
