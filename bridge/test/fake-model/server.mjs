// Test only: a pretend Anthropic Messages API, a pretend Gemini API (P3.17) and a pretend GPT (OpenAI's Responses
// API). It follows a script instead of thinking, records every request it gets, and costs nothing. Real Pi, and
// the model proxy, talk to it as to Anthropic on /v1/messages, as to Gemini on
// /models/<model>:streamGenerateContent, and as to GPT on /responses. The Anthropic stream format comes from the
// P0 spike (scripts/spike/fake-bridge.mjs), and the others from Pi's captured calls, all of which real Pi accepted.
//
// Script steps, one per model call:
//   { text }                  a normal answer
//   { thinking, text }        the model's thinking first, as a string or a list of streamed pieces
//   { tool, input }           a tool call, matched to the tool name Pi lists
//   { text, cutOff: true }    stops with max_tokens
//   { text, streamError }     some text, then Anthropic's stream error event
//   { status, error }         an HTTP error, such as 401 or 529
//   { hold: true }            never answers
//   { text, usage }           GPT only: the token counts the answer reports, in OpenAI's form
import { createServer } from "node:http";

function sendJson(res, status, value) {
	const body = JSON.stringify(value);
	res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
	res.end(body);
}

function sseEvent(res, type, data) {
	res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
}

// Pi lists MCP tools under their own names, or with a server prefix such as "server__name". Anthropic's
// format lists tools directly, Gemini's inside functionDeclarations, and GPT's inside the chat itself.
function listedToolName(body, wanted) {
	const inChat = (Array.isArray(body.input) ? body.input : []).filter((item) => item?.type === "additional_tools").flatMap((item) => item.tools);
	const tools = [...(Array.isArray(body.tools) ? body.tools : []), ...inChat];
	const names = tools.flatMap((tool) => (Array.isArray(tool.functionDeclarations) ? tool.functionDeclarations : [tool])).map((tool) => tool.name);
	return names.find((name) => name === wanted || name.endsWith(`__${wanted}`)) ?? wanted;
}

// Gemini's path names the model: /models/<model>:streamGenerateContent.
export const GEMINI_PATH = /^\/models\/([A-Za-z0-9._-]+):streamGenerateContent$/;

// A step's thinking as its streamed pieces.
function thinkingPieces(step) {
	if (step.thinking === undefined) return [];
	return Array.isArray(step.thinking) ? step.thinking : [step.thinking];
}

// Gemini streams one JSON answer per "data:" line. A tool call is a functionCall part, and thinking (a
// thought summary) is a part marked thought: true.
function streamGeminiAnswer(res, body, step, number, model) {
	res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
	const parts = thinkingPieces(step).map((piece) => ({ text: piece, thought: true }));
	if (step.text !== undefined) parts.push({ text: step.text });
	if (step.tool) parts.push({ functionCall: { name: listedToolName(body, step.tool), args: step.input ?? {} } });
	const chunk = { candidates: [{ content: { role: "model", parts }, finishReason: step.cutOff ? "MAX_TOKENS" : "STOP", index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }, modelVersion: model, responseId: `fake_${number}` };
	res.end(`data: ${JSON.stringify(chunk)}\n\n`);
}

// GPT streams each part of its answer as an output item: its thinking (a reasoning summary, with the full
// thinking encrypted), its text, or a tool call. The last event has the whole answer and the token counts.
function streamGptAnswer(res, body, step, number) {
	res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
	const output = [];
	const item = (started, done, pieces = []) => {
		const output_index = output.length;
		sseEvent(res, "response.output_item.added", { output_index, item: started });
		for (const [type, fields] of pieces) sseEvent(res, type, { output_index, item_id: done.id, ...fields });
		sseEvent(res, "response.output_item.done", { output_index, item: done });
		output.push(done);
	};
	sseEvent(res, "response.created", { response: { id: `resp_fake_${number}`, status: "in_progress", output: [] } });
	const thinking = thinkingPieces(step);
	if (thinking.length) {
		const id = `rs_fake_${number}`;
		item({ type: "reasoning", id, summary: [] }, { type: "reasoning", id, summary: [{ type: "summary_text", text: thinking.join("") }], encrypted_content: `fake_encrypted_${number}` },
			thinking.map((delta) => ["response.reasoning_summary_text.delta", { summary_index: 0, delta }]));
	}
	if (step.streamError) {
		sseEvent(res, "error", step.streamError);
		return res.end();
	}
	if (step.text !== undefined) {
		const message = { type: "message", id: `msg_fake_${number}`, role: "assistant" };
		item({ ...message, status: "in_progress", content: [] }, { ...message, status: "completed", phase: "final_answer", content: [{ type: "output_text", text: step.text, annotations: [] }] },
			[["response.output_text.delta", { content_index: 0, delta: step.text }]]);
	}
	if (step.tool) {
		const call = { type: "function_call", id: `fc_fake_${number}`, call_id: `call_fake_${number}`, name: listedToolName(body, step.tool) };
		const asked = JSON.stringify(step.input ?? {});
		item({ ...call, arguments: "", status: "in_progress" }, { ...call, arguments: asked, status: "completed" }, [["response.function_call_arguments.delta", { delta: asked }]]);
	}
	const usage = step.usage ?? { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
	const status = step.cutOff ? "incomplete" : "completed";
	sseEvent(res, `response.${status}`, { response: { id: `resp_fake_${number}`, model: body.model, status, output, usage, ...(step.cutOff ? { incomplete_details: { reason: "max_output_tokens" } } : {}) } });
	res.end();
}

function streamAnswer(res, body, step, number) {
	res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
	sseEvent(res, "message_start", {
		message: { id: `msg_fake_${number}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
	});
	let index = 0;
	// Claude's summarized thinking: a thinking block, its pieces, then the signature Claude always sends.
	const thinking = thinkingPieces(step);
	if (thinking.length) {
		sseEvent(res, "content_block_start", { index, content_block: { type: "thinking", thinking: "", signature: "" } });
		for (const piece of thinking) sseEvent(res, "content_block_delta", { index, delta: { type: "thinking_delta", thinking: piece } });
		sseEvent(res, "content_block_delta", { index, delta: { type: "signature_delta", signature: `fake_signature_${number}` } });
		sseEvent(res, "content_block_stop", { index });
		index += 1;
	}
	if (step.text !== undefined) {
		sseEvent(res, "content_block_start", { index, content_block: { type: "text", text: "" } });
		sseEvent(res, "content_block_delta", { index, delta: { type: "text_delta", text: step.text } });
	}
	if (step.streamError) {
		res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: step.streamError })}\n\n`);
		res.end();
		return;
	}
	if (step.text !== undefined) {
		sseEvent(res, "content_block_stop", { index });
		index += 1;
	}
	if (step.tool) {
		sseEvent(res, "content_block_start", { index, content_block: { type: "tool_use", id: `toolu_fake_${number}_${index}`, name: listedToolName(body, step.tool), input: {} } });
		sseEvent(res, "content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(step.input ?? {}) } });
		sseEvent(res, "content_block_stop", { index });
	}
	const stopReason = step.tool ? "tool_use" : step.cutOff ? "max_tokens" : "end_turn";
	sseEvent(res, "message_delta", { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 1 } });
	sseEvent(res, "message_stop", {});
	res.end();
}

export async function startFakeModel({ host = "127.0.0.1", port = 0 } = {}) {
	const requests = [];
	let steps = [];
	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const raw = Buffer.concat(chunks).toString("utf8");
		let body;
		try {
			body = JSON.parse(raw);
		} catch {
			body = undefined;
		}
		const record = { method: req.method, path: req.url, headers: { ...req.headers }, body, raw, closedEarly: false };
		requests.push(record);
		// The caller hung up before the answer was finished, for example after a Stop.
		res.on("close", () => { if (!res.writableEnded) record.closedEarly = true; });
		const pathname = new URL(req.url || "/", "http://fake-model.invalid").pathname;
		const gemini = GEMINI_PATH.exec(pathname);
		const gpt = pathname === "/responses";
		if (req.method !== "POST" || (pathname !== "/v1/messages" && !gemini && !gpt) || !body) {
			return sendJson(res, 404, { type: "error", error: { type: "not_found_error", message: "Not found" } });
		}
		const step = steps.shift() ?? { text: "FAKE-MODEL-HAS-NO-MORE-STEPS" };
		if (step.hold) return;
		// An HTTP error in the format of the API that was called: { type, message } for Anthropic,
		// { code, message, status } for Gemini, and { message, type, param, code } for GPT.
		if (step.status) return sendJson(res, step.status, gemini || gpt ? { error: step.error } : { type: "error", error: step.error });
		if (gemini) return streamGeminiAnswer(res, body, step, requests.length, gemini[1]);
		if (gpt) return streamGptAnswer(res, body, step, requests.length);
		streamAnswer(res, body, step, requests.length);
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, resolve);
	});
	return {
		url: `http://${host}:${server.address().port}`,
		requests,
		// Replaces the steps and clears the records, so each test starts fresh.
		script(next) {
			steps = [...next];
			requests.length = 0;
		},
		close() {
			server.closeAllConnections();
			return new Promise((resolve) => server.close(resolve));
		},
	};
}
