import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { currentChat } from "../../../bridge/core/chat-scope.mjs";
import { env, requiredEnv } from "../../../bridge/core/environment.mjs";
import { describeArtifact, inputFile, markdownLinks, operationDirectory, safeFilename, saveRemoteFile, stripServiceFileLinks } from "../../../bridge/core/files.mjs";
import { requestCompletion } from "../../../bridge/core/http.mjs";
import { usageHeaders } from "./rag.mjs";

const translatorBase = () => env("TRANSLATOR_BASE_URL", "https://www.devtranslate.paralegal.lk/api").replace(/\/$/, "");
const OUTPUT_EXTENSIONS = new Set([".pdf", ".docx", ".md", ".txt"]);

export function translatedOutputName(link, index = 0) {
	const parsed = new URL(link.url, translatorBase());
	const remotePath = parsed.searchParams.get("file") || parsed.searchParams.get("filename") || parsed.pathname;
	const candidate = safeFilename(path.basename(remotePath.replaceAll("\\", "/")), "");
	if (candidate && OUTPUT_EXTENSIONS.has(path.extname(candidate).toLowerCase())) return candidate;
	const label = String(link.label || "").toLowerCase();
	const extension = label.includes("docx") ? ".docx" : label.includes("pdf") ? ".pdf" : label.includes("markdown") || label.includes("text") ? ".md" : ".bin";
	return `translated-document-${index + 1}${extension}`;
}

function visibleResponse(value) {
	return String(value || "").replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

// The translator's tokens go into this reply's meter, which the bridge adds to what LibreChat is told
// (server/openai.mjs), as RAG's do (services/rag.mjs). Native CLI runs have no meter.
function addToMeter(usage) {
	if (usage && typeof usage === "object") currentChat().metering?.toolUsage?.push(usage);
}

async function translate(content, sourcePath, onProgress = () => {}) {
	const parts = [{ type: "text", text: content }];
	if (sourcePath) {
		const file = await inputFile(sourcePath);
		parts.push({ type: "file", file: { filename: file.name, mime_type: "application/octet-stream", file_data: `data:application/octet-stream;base64,${file.base64}` } });
	}
	// The translator ends its stream with its real usage, and keeps a usage record tagged with these IDs.
	return requestCompletion(`${translatorBase()}/v1/chat/completions`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${requiredEnv("TRANSLATOR_API_KEY")}`, ...usageHeaders(currentChat().metering) },
		body: JSON.stringify({ model: "translate-chat", stream: true, messages: [{ role: "user", content: parts }] }),
	}, "Translator Siriwardena", 1_200_000, onProgress, addToMeter);
}
export async function translateText(args, { onProgress = () => {} } = {}) {
	onProgress(`Translator Siriwardena is translating the supplied text to ${args.target_language}…`);
	return { translation: await translate(`Translate the following text to ${args.target_language}.\n\n${args.text}`, undefined, onProgress) };
}
export async function translateDocument(args, { onProgress = () => {} } = {}) {
	const operation = await operationDirectory("translation");
	onProgress(`Translator Siriwardena is translating the document to ${args.target_language}…`);
	const response = visibleResponse(await translate(`${args.instructions || "Translate this document"}\nTarget language: ${args.target_language}`, args.file_path, onProgress));
	const files = [];
	onProgress("Collecting the translated document artifacts…");
	for (const [index, link] of markdownLinks(response).entries()) {
		try { files.push(await saveRemoteFile(operation.directory, { name: translatedOutputName(link, index), url: link.url }, translatorBase(), index)); }
		catch { /* Keep the translated text if an optional file download fails. */ }
	}
	return { operation_id: operation.id, response: stripServiceFileLinks(response), artifacts: files.map((item) => describeArtifact(item, operation.id)) };
}

// Document jobs, through the translator's /agent/translations routes: a document is started as a job on the
// translator and checked until it is done or failed, so no call stays open for a whole translation.
const LANGUAGE_NAMES = { en: "English", si: "Sinhala", ta: "Tamil" };
const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A job still working: the translator detecting its language (preparing), waiting for a worker, or translating.
const STILL_WORKING = new Set(["preparing", "queued", "running"]);
// A translation still running this long before the run's limit (chat.runEndsAt, server/openai.mjs) is
// handed back with its task_id, so the answer is written before the run is stopped.
const HAND_BACK_MS = 3 * 60_000;
// Jobs whose usage is already in a reply's meter. A finished job can be checked again, in this reply or a
// later one, and its files delivered again, but its tokens were spent once. Kept in this process, so a bridge
// restart forgets them, and for a day: the translator forgets a job after that.
const COUNTED_JOBS = new Map();
const COUNTED_FOR_MS = 24 * 60 * 60_000;

function addJobUsageOnce(taskId, usage) {
	const now = Date.now();
	for (const [id, countedAt] of COUNTED_JOBS) if (now - countedAt > COUNTED_FOR_MS) COUNTED_JOBS.delete(id);
	if (!usage || typeof usage !== "object" || COUNTED_JOBS.has(taskId)) return;
	COUNTED_JOBS.set(taskId, now);
	addToMeter(usage);
}

// The name the user gave an upload. The bridge stores uploads under their content hash, and keeps their names
// in the uploads folder's .manifest.json (server/openai.mjs). Pi can't write to that folder.
async function originalName(file) {
	const { uploads } = currentChat().folders;
	if (!uploads || path.dirname(file.absolute) !== path.resolve(uploads)) return file.name;
	try {
		const manifest = JSON.parse(await readFile(path.join(uploads, ".manifest.json"), "utf8"));
		return Object.values(manifest.files || {}).find((entry) => entry?.filename === file.name)?.originalName || file.name;
	} catch {
		return file.name;
	}
}

// "lease.pdf" translated to Sinhala comes back as "lease - Sinhala.pdf" and "lease - Sinhala.docx", not under
// the translator's own long file names. Without the original name, those names are kept.
function deliveredName(job, kind, url, index) {
	const fallback = translatedOutputName({ url, label: kind }, index);
	const language = LANGUAGE_NAMES[job.target_language];
	const stem = path.parse(String(job.original_filename || "")).name;
	return stem && language ? safeFilename(`${stem} - ${language}.${kind}`, fallback) : fallback;
}

// A refusal carries the translator's own reason, such as "already in Tamil".
async function jobRequest(pathname, init, timeoutMs) {
	let response;
	try {
		response = await fetch(`${translatorBase()}${pathname}`, { ...init, headers: { ...init.headers, Authorization: `Bearer ${requiredEnv("TRANSLATOR_API_KEY")}` }, signal: AbortSignal.timeout(timeoutMs) });
	} catch (error) {
		throw new Error(`Translator Siriwardena could not be reached: ${error instanceof Error ? error.message : String(error)}`);
	}
	const text = await response.text();
	let value;
	try { value = JSON.parse(text); } catch { /* Not JSON: reported below. */ }
	if (!response.ok) throw new Error(typeof value?.detail === "string" ? value.detail : `Translator Siriwardena returned HTTP ${response.status}`);
	if (!value || typeof value !== "object") throw new Error("Translator Siriwardena returned an invalid reply");
	return value;
}

export async function startDocumentTranslation(args, { onProgress = () => {} } = {}) {
	const file = await inputFile(args.file_path);
	onProgress(`Sending the document to Translator Siriwardena for translation to ${args.target_language}…`);
	const job = await jobRequest("/agent/translations", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...usageHeaders(currentChat().metering) },
		body: JSON.stringify({
			file: { filename: file.name, content_base64: file.base64 },
			original_filename: await originalName(file),
			target_language: args.target_language,
			...(args.source_language ? { source_language: args.source_language } : {}),
		}),
	}, 180_000);
	return {
		task_id: job.task_id,
		status: "started",
		pages: job.pages,
		from: LANGUAGE_NAMES[job.source_language] || job.source_language || "being detected by the translator",
		to: LANGUAGE_NAMES[job.target_language] || job.target_language,
		next_step: "Tell the user the translation has started, with this task_id. Then call translator_siriwardena_document_status with it, and keep calling it until the translation is done or failed.",
	};
}

// Checks the job every checkEveryMs for up to waitMs, and delivers its files once it is done. Only near the
// run's limit does it stop sooner, to hand a translation still running back. Tests pass shorter times.
export async function documentTranslationStatus(args, { onProgress = () => {} } = {}, { waitMs = 90_000, checkEveryMs = 10_000 } = {}) {
	const taskId = String(args.task_id || "").trim();
	if (!JOB_ID.test(taskId)) throw new Error("task_id must be the job number that translator_siriwardena_start_document returned.");
	const { runEndsAt } = currentChat();
	const handBackAt = runEndsAt ? runEndsAt - HAND_BACK_MS : Number.POSITIVE_INFINITY;
	const deadline = Math.min(Date.now() + waitMs, handBackAt);
	let job = await jobRequest(`/agent/translations/${taskId}`, {}, 30_000);
	while (STILL_WORKING.has(job.status) && Date.now() + checkEveryMs <= deadline) {
		onProgress(`Translator Siriwardena is translating the document (${job.progress ?? 0}% done)…`);
		await delay(checkEveryMs);
		job = await jobRequest(`/agent/translations/${taskId}`, {}, 30_000);
	}
	if (job.status === "failed") throw new Error(`The translation failed: ${job.error || "no reason was given"}`);
	if (job.status !== "done") {
		// Room for at least one more check before the hand-back time.
		const keepChecking = handBackAt - Date.now() > checkEveryMs;
		return {
			task_id: taskId,
			status: job.status,
			progress: job.progress ?? 0,
			minutes_running: job.minutes_running,
			keep_checking: keepChecking,
			next_step: keepChecking
				? "Still translating. Call translator_siriwardena_document_status again with the same task_id."
				: "This reply is near its time limit. Tell the user the translation is still running, give them the task_id, and say they can ask for it later.",
		};
	}
	// The job's tokens (its "done" reply's usage), once, before delivery: they were spent either way.
	addJobUsageOnce(taskId, job.usage);
	const operation = await operationDirectory("translation");
	const files = [];
	const notes = [];
	for (const [index, [kind, url]] of Object.entries(job.files || {}).entries()) {
		try { files.push(await saveRemoteFile(operation.directory, { name: deliveredName(job, kind, url, index), url }, translatorBase(), index)); }
		catch (error) { notes.push(`The translated ${kind.toUpperCase()} couldn't be delivered: ${error instanceof Error ? error.message : String(error)}`); }
	}
	if (!files.length) throw new Error(`The translation finished, but its files couldn't be delivered. ${notes.join(" ")}`.trim());
	return { task_id: taskId, status: "done", pages: job.pages, operation_id: operation.id, artifacts: files.map((item) => describeArtifact(item, operation.id)), ...(notes.length ? { notes } : {}) };
}
