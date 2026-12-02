#!/usr/bin/env node
import http from "node:http";
import https from "node:https";
import readline from "node:readline";
import { dispatchMcpRequest } from "./server.mjs";

const gateway = String(process.env.JUNIOR_SILVA_MCP_GATEWAY_URL || "").trim();
const runToken = String(process.env.JS_RUN_TOKEN || "").trim();
// A little longer than Pi's own 20-minute tool timeout (.pi/mcp.json). JS_TOOL_CALL_TIMEOUT_MS shortens it in tests.
const CALL_TIMEOUT_MS = Number(process.env.JS_TOOL_CALL_TIMEOUT_MS) || 1_220_000;
const lines = readline.createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });

// The same POST as sandbox-launcher.mjs, which must stay one self-contained file. Not Node's fetch: the
// bridge replies only when the tool has finished, and fetch gives up on a reply that hasn't started within
// 5 minutes. node:http waits, and timeoutMs is the only limit.
function postJson(url, headers, body, timeoutMs) {
	return new Promise((resolve, reject) => {
		const target = new URL(url);
		const request = (target.protocol === "https:" ? https : http).request(target, {
			method: "POST",
			headers: { ...headers, "Content-Length": Buffer.byteLength(body) },
		});
		const timer = setTimeout(() => request.destroy(Object.assign(new Error("The tool call took too long"), { name: "TimeoutError" })), timeoutMs);
		const finish = (error, reply) => {
			clearTimeout(timer);
			if (error) reject(error);
			else resolve(reply);
		};
		request.on("response", (response) => {
			const chunks = [];
			response.on("data", (chunk) => chunks.push(chunk));
			response.on("end", () => finish(undefined, { status: response.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
			response.on("close", () => {
				if (!response.complete) finish(new Error("The bridge's reply was cut off"));
			});
		});
		request.on("error", (error) => finish(error));
		request.end(body);
	});
}

async function forward(message) {
	if (!gateway) return dispatchMcpRequest(message, { onProgress: send });
	const headers = { "Content-Type": "application/json", ...(runToken ? { Authorization: `Bearer ${runToken}` } : {}) };
	const response = await postJson(gateway, headers, JSON.stringify(message), CALL_TIMEOUT_MS);
	if (response.status === 202) return undefined;
	if (response.status < 200 || response.status > 299) throw new Error("The local legal-tool gateway is unavailable.");
	return JSON.parse(response.text);
}

function send(value) { process.stdout.write(`${JSON.stringify(value)}\n`); }
lines.on("line", (line) => {
	if (!line.trim()) return;
	let message;
	try { message = JSON.parse(line); } catch { return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid MCP request." } }); }
	// The error must carry the call's own ID. Pi can't match one without it, and would wait for its
	// 20-minute tool timeout. A notification expects no reply at all.
	void forward(message).then((value) => { if (value) send(value); }).catch(() => {
		if (message.id !== undefined) send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "The local legal-tool gateway is unavailable." } });
	});
});
