// What Pi may ask GPT for, through the model proxy. It's OpenAI's Responses API, and only the parts that Pi's own
// code sends (packages/ai/src/api/openai-responses.ts and openai-responses-shared.ts), checked against real Pi's
// calls. The rules come from Junior De Saram's bridge. Everything else is refused, such as:
//   - OpenAI's own tools: web search, file search, code and MCP servers, which would reach the internet or
//     stored data for Pi;
//   - a link to a picture or a file, which OpenAI would fetch, with client text in the address;
//   - stored answers: none may be kept, and none from an earlier call may be named;
//   - service_tier, which Pi never sends: "priority" costs twice as much.
const only = (value, fields) => value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((key) => fields.includes(key));
const text = (value) => typeof value === "string";
const optionalText = (value) => value === undefined || text(value);

const FIELDS = ["model", "input", "stream", "store", "max_output_tokens", "temperature", "prompt_cache_key", "prompt_cache_options", "reasoning", "include", "tools", "tool_choice"];
const INLINE_IMAGE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;

// Pi's own tools are functions, or custom tools with a grammar. OpenAI's own tools have other types.
function localTool(tool) {
	if (tool?.type === "function") return only(tool, ["type", "name", "description", "parameters", "strict", "defer_loading"]) && text(tool.name);
	return tool?.type === "custom" && only(tool, ["type", "name", "description", "format", "defer_loading"]) && text(tool.name)
		&& only(tool.format, ["type", "syntax", "definition"]) && tool.format.type === "grammar" && text(tool.format.syntax) && text(tool.format.definition);
}

const localTools = (tools) => Array.isArray(tools) && tools.every(localTool);

// Text, or a picture that's inside the call itself.
function inlinePart(part) {
	if (part?.type === "input_text") return only(part, ["type", "text"]) && text(part.text);
	return part?.type === "input_image" && only(part, ["type", "detail", "image_url"]) && (part.detail === undefined || ["auto", "low", "high", "original"].includes(part.detail))
		&& text(part.image_url) && INLINE_IMAGE.test(part.image_url);
}

const inlineContent = (content) => text(content) || (Array.isArray(content) && content.every(inlinePart));

function outputPart(part) {
	return part?.type === "output_text" && only(part, ["type", "text", "annotations"]) && text(part.text) && (part.annotations === undefined || (Array.isArray(part.annotations) && part.annotations.length === 0));
}

const replayedText = (part, type) => only(part, ["type", "text"]) && part.type === type && text(part.text);
const reasoningSettings = (value) => only(value, ["effort", "summary"]) && optionalText(value.effort) && optionalText(value.summary);

// One entry of the chat so far, as Pi writes it.
function chatItem(item) {
	switch (item?.type) {
		case undefined:
		case "message":
			if (!only(item, ["type", "role", "content", "status", "id", "phase"]) || !["user", "system", "developer", "assistant"].includes(item.role)) return false;
			if (item.role === "assistant") return Array.isArray(item.content) && item.content.every(outputPart);
			return item.id === undefined && inlineContent(item.content);
		case "function_call":
		case "custom_tool_call": {
			// What the tool was asked is data for our own tools, so it isn't searched.
			const asked = item.type === "function_call" ? "arguments" : "input";
			return only(item, ["type", "id", "call_id", "name", asked, "namespace"]) && text(item.call_id) && text(item.name) && text(item[asked]) && optionalText(item.id) && optionalText(item.namespace);
		}
		case "function_call_output":
		case "custom_tool_call_output":
			return only(item, ["type", "call_id", "output"]) && text(item.call_id) && inlineContent(item.output);
		// GPT's own earlier thinking, encrypted by OpenAI. It's sent back whole, because nothing is stored there.
		case "reasoning":
			return only(item, ["type", "id", "summary", "content", "encrypted_content", "status"]) && text(item.id) && text(item.encrypted_content) && item.encrypted_content.length > 0
				&& Array.isArray(item.summary) && item.summary.every((part) => replayedText(part, "summary_text"))
				&& (item.content == null || (Array.isArray(item.content) && item.content.every((part) => replayedText(part, "reasoning_text"))));
		case "configuration_update":
			return only(item, ["type", "reasoning"]) && reasoningSettings(item.reasoning);
		// Pi lists its tools inside the chat, so they can change without losing the cache.
		case "additional_tools":
			return only(item, ["type", "role", "tools"]) && item.role === "developer" && localTools(item.tools);
		case "tool_search_call":
			return only(item, ["type", "call_id", "execution", "status", "arguments"]) && item.execution === "client" && item.status === "completed" && text(item.call_id)
				&& only(item.arguments, ["query", "limit"]) && text(item.arguments.query) && Number.isInteger(item.arguments.limit);
		case "tool_search_output":
			return only(item, ["type", "call_id", "execution", "status", "tools"]) && item.execution === "client" && item.status === "completed" && text(item.call_id) && localTools(item.tools);
		default:
			return false;
	}
}

// Returns why a GPT call isn't allowed, or undefined when it is.
export function openaiCallProblem(body, allowedModel) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return "the body isn't a JSON object";
	const extra = Object.keys(body).find((field) => !FIELDS.includes(field));
	if (extra !== undefined) return `the field "${extra}" isn't allowed`;
	if (!allowedModel || body.model !== allowedModel) return "that model isn't allowed";
	if (body.stream !== true) return "the answer must be streamed";
	if (body.store !== false) return "answers must not be stored at OpenAI";
	if (!Array.isArray(body.input) || !body.input.every(chatItem)) return "only the chat itself is allowed, with its pictures inside the call";
	if (body.tools !== undefined && !localTools(body.tools)) return "only Pi's own tools are allowed";
	const choice = body.tool_choice;
	if (choice !== undefined && !["auto", "none", "required"].includes(choice) && !(only(choice, ["type", "name"]) && ["function", "custom"].includes(choice.type) && text(choice.name))) return "only Pi's own tools can be chosen";
	if (body.reasoning !== undefined && !reasoningSettings(body.reasoning)) return "unsupported reasoning settings";
	if (body.include !== undefined && !(Array.isArray(body.include) && body.include.every((value) => value === "reasoning.encrypted_content"))) return "only the encrypted thinking can be included";
	if (!optionalText(body.prompt_cache_key)) return "unsupported cache settings";
	if (body.prompt_cache_options !== undefined && !(only(body.prompt_cache_options, ["mode"]) && body.prompt_cache_options.mode === "explicit")) return "unsupported cache settings";
	return undefined;
}
