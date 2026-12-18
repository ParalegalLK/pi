// The fixed texts a user sees in the chat when a message can't be answered as usual, for both agents. LibreChat
// shows them word for word, so they never carry an error's own text: an AI service's error can hold part of a key.
import { agent } from "../core/environment.mjs";

const NOT_COMPLETE_NOTE = "**This answer isn't complete.** The AI service stopped before it finished, so please don't rely on the text below. Send your message again to retry, and contact the administrator if this keeps happening.";
const CUT_OFF_NOTE = "**This answer was cut off** because it reached the length limit, so it's incomplete. You can ask me to continue.";
const NO_ANSWER_NOTE = "**I couldn't finish this answer.** The AI service stopped before it wrote anything. Send your message again to retry, and contact the administrator if this keeps happening.";

// Pi exits as a success even when a model call fails, so only its last message says how the
// run ended. Only "stop" means finished. No stop reason means an extension answered without
// a model call. The notes are fixed text, because LibreChat shows error text word for word.
// refusedBy is the provider that refused our key or account during the run (model-proxy.mjs), if any.
export function finishedAnswer(text, stopReason, refusedBy) {
	const answer = text.trim();
	if (stopReason === undefined || stopReason === "stop") return answer;
	if (refusedBy) return answer ? `${accessRefusedText(refusedBy)}\n\n---\n\n${answer}` : accessRefusedText(refusedBy);
	if (!answer) return NO_ANSWER_NOTE;
	if (stopReason === "length") return `${answer}\n\n---\n\n${CUT_OFF_NOTE}`;
	return `${NOT_COMPLETE_NOTE}\n\n---\n\n${answer}`;
}

const PROVIDER_NAMES = { anthropic: "Anthropic (Claude)", google: "Google (Gemini)", openai: "OpenAI (GPT)" };

// When the AI service refused our key or account, so the user knows it isn't their message (OR8).
export function accessRefusedText(provider) {
	return `**I couldn't answer, because the AI service refused our access.** ${PROVIDER_NAMES[provider] ?? "The AI service"} didn't accept our key or account. Please tell the administrator. Meanwhile you can pick another model and send your message again.`;
}

// When a message's run reached the agent's time limit, given in milliseconds.
export function timeLimitText(limitMs) {
	return `**I stopped, because this took longer than ${duration(limitMs)}**, the limit for one message. Its answer was lost. Please ask for less at once, for example one document or one question, and send it again.`;
}

function duration(ms) {
	const [count, unit] = ms >= 60_000 ? [Math.round(ms / 60_000), "minute"] : [Math.max(1, Math.round(ms / 1000)), "second"];
	return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

// When a file, or a message's files together, are over the agent's limits. A message carries its files in
// base64, a third bigger than the files, so its own limit holds about three quarters of it in files.
export function tooBigText(maxFileBytes, maxBodyBytes) {
	const megabytes = (bytes) => Math.floor(bytes / (1024 * 1024));
	return `**This is too big for me.** I can read files up to ${megabytes(maxFileBytes)} MB each, and about ${megabytes((maxBodyBytes * 3) / 4)} MB of files in one message. Please send a smaller file, or fewer files at once.`;
}

// What the chat shows for a failed message: its own fixed text, the size text for 413, a client error's
// message (such as the busy text), or the general sentence, which hides everything else.
export function failureText(error, { maxFileBytes, maxBodyBytes }) {
	if (error?.userMessage) return error.userMessage;
	const status = Number(error?.status || 500);
	if (status === 413) return tooBigText(maxFileBytes, maxBodyBytes);
	return status < 500 ? error.message : `${agent.name} could not complete this request. Please retry or contact the administrator.`;
}
