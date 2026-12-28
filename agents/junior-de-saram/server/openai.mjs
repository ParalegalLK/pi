// Junior De Saram's chat endpoint, which LibreChat calls. It came from his own repo (D-L-F-De-Saram/pi, 5725b2bdc).
// Everything about isolation is the shared code in bridge/. Pi runs only in its own container (DS_PI_EXECUTOR).
import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import readline from 'node:readline';
import { restoreCitations } from '../core/citations.mjs';
import { createTrace } from '../core/trace.mjs';
import { startChatStream, streamChatDelta as delta, finishChatStream as finish } from '../core/chat-stream.mjs';
import { artifactDownload } from '../core/artifacts.mjs';
import { publicCitationText, sourceCitationText } from '../core/source-citations.mjs';
import { deliverPreviews, rememberPreview } from '../core/preview-delivery.mjs';
import { conversationUploadPaths, fileCandidates, maxFile, piPrompt, saveUploads, textUploads } from '../core/uploads.mjs';
import { syncCatalog } from '../core/drafting-catalog.mjs';
import { createChatFolders, requestIdentity, resolveChatScope, runInChat } from '../../../bridge/core/chat-scope.mjs';
import { agent } from '../../../bridge/core/environment.mjs';
import { loadModelChoices, modelChoice, piModelsCatalog } from '../../../bridge/server/model-choice.mjs';
import { createSlotPool, piAddress, startContainerPi } from '../../../bridge/server/pi-executor.mjs';
import { createRunToken, revokeRunToken } from '../../../bridge/server/run-tokens.mjs';
import { arrivedOnPiNetwork, startGateway } from '../../../bridge/server/gateway.mjs';
import { readJsonBody } from '../../../bridge/server/request-body.mjs';
import { requestModelUsage, sessionFileSizes } from '../../../bridge/server/session-usage.mjs';
import { recordPiUsage } from '../../../bridge/server/usage-ledger.mjs';
import { addModelUsage, createModelUsage, openAiUsage } from '../../../bridge/server/usage.mjs';
import { failureText, finishedAnswer, timeLimitText } from '../../../bridge/server/user-messages.mjs';

const port = Number(process.env.JUNIOR_DE_SARAM_PORT || agent.port);
const modelName = process.env.JUNIOR_DE_SARAM_MODEL_NAME || agent.chatModel;
const serial = new Map();
// How long the Thoughts box may stay without text before the invisible keep-alive character.
const QUIET_MS = 15_000;
const MAX_BODY = Number(process.env.JUNIOR_DE_SARAM_MAX_BODY_BYTES || 60 * 1024 * 1024);
if ((process.env.DS_PI_EXECUTOR || 'container') !== 'container') throw Error('DS_PI_EXECUTOR must be container: Pi always runs in a container of its own');
if (String(process.env.DS_IDENTITY_SECRET || '').length < 32 || String(process.env.JUNIOR_DE_SARAM_ARTIFACT_SECRET || '').length < 32) throw Error('Identity and artifact signing secrets must each be at least 32 characters');
const choices = loadModelChoices();
const slotCount = Number(process.env.DS_SLOTS || 3);
if (!Number.isInteger(slotCount) || slotCount < 1 || slotCount > 254) throw Error('DS_SLOTS must be between 1 and 254');
const slotPool = createSlotPool(slotCount, Number(process.env.DS_SLOT_WAIT_MS || 300000));
const runnerUrl = process.env.DS_RUNNER_URL || '';
const runnerSecret = process.env.DS_RUNNER_SECRET || '';
if (!/^http:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/?$/.test(runnerUrl) || runnerSecret.length < 32) throw Error('A private runner URL and secret are required');

function json(res, status, value) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); }
function authorised(req) { const given = Buffer.from((req.headers.authorization || '').replace(/^Bearer\s+/i, '')); const expected = Buffer.from(process.env.JUNIOR_DE_SARAM_API_KEY || ''); return !!expected.length && given.length === expected.length && timingSafeEqual(given, expected); }
function textOf(content) { return typeof content === 'string' ? content : Array.isArray(content) ? content.filter((part) => part.type === 'text').map((part) => part.text || '').join('\n') : ''; }
function citedResult(event) { return textOf(event.result?.content || event.result?.message?.content || event.result); }
function structuredResult(event) {
  const value = event.result?.structuredContent || event.result?.message?.structuredContent;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const nested = value.structuredContent;
  return nested && typeof nested === 'object' && !Array.isArray(nested) ? nested : value;
}
function previewResult(event) {
  const structured = structuredResult(event);
  if (typeof structured?.artifact_markup === 'string' || Array.isArray(structured?.previews)) return structured;
  try { return JSON.parse(citedResult(event)); } catch { return undefined; }
}
async function run(chat, requestId, prompt, onThinkingDelta, trace, choice, signal) {
  const workspace = path.join(chat.folders.workspace, 'requests', requestId);
  const timeoutMs = Number(process.env.DS_RUN_TIMEOUT_MS || process.env.JUNIOR_DE_SARAM_PI_TIMEOUT_MS || agent.replyTimeoutMs);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3_600_000) throw Error('DS_RUN_TIMEOUT_MS must be between 1000 and 3600000');
  let slot; let runToken; let pi;
  try {
    signal.throwIfAborted();
    slot = await slotPool.take(signal);
    // The run token holds this object, and the gateway marks it when the AI service refuses our key (model-proxy.mjs).
    const runChat = { ...chat, requestWorkspace: workspace };
    runToken = createRunToken(runChat, timeoutMs, piAddress(slot), { provider: choice.provider, id: choice.model });
    pi = startContainerPi({ runnerUrl, runnerSecret, run: { requestId, userHash: chat.userHash, chatHash: chat.chatHash, slot, runToken, provider: choice.provider, model: choice.model, thinking: choice.thinking }, prompt: piPrompt(prompt.instruction, prompt.files, workspace) });
    const abortRun = () => pi.stop();
    signal.addEventListener('abort', abortRun, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; abortRun(); }, timeoutMs);
    try {
      return await collectRun(pi, onThinkingDelta, trace, runChat);
    } catch (error) {
      if (timedOut) throw Object.assign(Error('Pi request timed out'), { userMessage: timeLimitText(timeoutMs) });
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abortRun);
    }
  } finally {
    if (runToken) revokeRunToken(runToken);
    if (slot) slotPool.release(slot);
  }
}

// chat is the run's chat: its metering is the message's usage record (usage-ledger.mjs), where each model call
// counts as it comes, and aiAccessRefused names the provider that refused our key, if one did.
async function collectRun(pi, onThinkingDelta, trace, chat) {
  const emittedThinkingDeltaAtIndex = new Set();
  let answer = ''; const research = []; const previews = new Map(); let deliverablePrepared = false; let researchFailed = false; let sourceCall = 0; let stopReason; const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const lines = readline.createInterface({ input: pi.stdout });
  for await (const line of lines) {
    let event; try { event = JSON.parse(line); } catch { continue; }
    trace?.event(event);
    if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'thinking_delta') {
      emittedThinkingDeltaAtIndex.add(event.assistantMessageEvent.contentIndex);
      onThinkingDelta(event.assistantMessageEvent.delta);
    }
    if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'thinking_end') {
      if (!emittedThinkingDeltaAtIndex.has(event.assistantMessageEvent.contentIndex)) {
        onThinkingDelta(event.assistantMessageEvent.content || '');
      }
    }
    if (event.type === 'tool_execution_end' && event.isError && /firm_research$|legal_source_retrieve_details$/.test(event.toolName || '')) researchFailed = true;
    if (event.type === 'tool_execution_end' && !event.isError) {
      const name = event.toolName || '';
      if (/firm_research$/.test(name)) research.push(citedResult(event));
      if (/legal_source_retrieve_details$/.test(name)) research.push(sourceCitationText(citedResult(event), `db-${++sourceCall}`));
      if (/public_web_search$|deep_public_web_research$/.test(name)) research.push(publicCitationText(citedResult(event), `public-${++sourceCall}`));
      if (/prepare_document_preview$|workbench_publish_artifact$|review_finalize_document$/.test(name)) { rememberPreview(previews, previewResult(event), name); deliverablePrepared = true; }
    }
    if (event.type === 'message_end' && event.message?.role === 'assistant') {
      const message = event.message; const content = textOf(message.content);
      if (content.trim()) answer = content;
      stopReason = message.stopReason;
      if (chat.metering) addModelUsage(chat.metering.live, message);
      if (message.usage) { usage.prompt_tokens += Number(message.usage.input || 0); usage.completion_tokens += Number(message.usage.output || 0); usage.total_tokens += Number(message.usage.input || 0) + Number(message.usage.output || 0); }
    }
  }
  const ending = await pi.done;
  if (ending.exitCode !== 0) throw Error(`Pi did not complete this request (${ending.exitCode ?? ending.reason})`);
  // Pi exits as a success even when a model call fails, so its last message says how the run ended. Only "stop"
  // means finished; any other ending gets its note from finishedAnswer(), as Junior Silva's answers do.
  const finished = stopReason === undefined || stopReason === 'stop';
  if (!finished) console.error(`[${agent.logName}] Pi's run ended early: ${stopReason}`);
  else if (!answer.trim()) throw Error('Pi did not complete this request (no answer)');
  if (finished && researchFailed && !research.length && !deliverablePrepared) answer = 'I could not reach the firm’s legal sources for this request, so I cannot give a sourced answer yet. Please retry once the research service is connected.';
  answer = restoreCitations(answer, research, { fallbackToResearch: !deliverablePrepared });
  answer = deliverPreviews(answer, previews);
  return { answer: finishedAnswer(answer, stopReason, chat.aiAccessRefused), usage };
}
function inConversation(key, task) { const previous = serial.get(key) || Promise.resolve(); const next = previous.catch(() => undefined).then(task); serial.set(key, next); next.finally(() => { if (serial.get(key) === next) serial.delete(key); }).catch(() => undefined); return next; }

const server = createServer(async (req, res) => {
  if (arrivedOnPiNetwork(req.socket.localAddress)) return json(res, 403, { error: { message: 'Not allowed' } });
  if (req.url === '/health') return json(res, 200, { ok: true, model: modelName });
  if (req.method === 'GET' && req.url?.startsWith('/artifacts/')) { try { return await artifactDownload(req, res); } catch { return json(res, 404, { error: { message: 'Artifact unavailable' } }); } }
  if (!authorised(req)) return json(res, 401, { error: { message: 'Unauthorized' } });
  if (req.method === 'GET' && req.url === '/v1/models') return json(res, 200, { object: 'list', data: [{ id: modelName, object: 'model' }] });
  if (req.method === 'GET' && req.url === '/v1/pi/models') return json(res, 200, piModelsCatalog(choices));
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return json(res, 404, { error: { message: 'Not found' } });
  let trace; let heartbeat; let metering;
  const stop = new AbortController();
  res.once('close', () => stop.abort());
  try {
    const body = await readJsonBody(req, MAX_BODY);
    const scope = resolveChatScope(req.headers, body);
    const choice = modelChoice(req.headers, choices);
    const uploads = textUploads(body.messages || []);
    const candidates = fileCandidates(body);
    if (!uploads.instruction && !uploads.files.length && !candidates.length) return json(res, 400, { error: { message: 'A user message or document is required' } });
    const id = `chatcmpl-${randomUUID()}`;
    const streaming = body.stream === true;
    // The message's usage record, written once it has ended, whatever the ending (usage-ledger.mjs).
    metering = { requestId: id, ...requestIdentity(req.headers), live: createModelUsage() };
    let lastWriteAt = Date.now();
    const onThinkingDelta = (text) => { if (!streaming || !text) return; delta(res, id, 'reasoning_content', text); lastWriteAt = Date.now(); };
    if (streaming) {
      startChatStream(res, id);
      // Every 15 s, a comment keeps the connection to LibreChat open. LibreChat drops comments, so after 15 s
      // with nothing written the Thoughts box also gets a zero-width space: invisible, but real text that
      // reaches the browser and keeps its page live during a long tool call (as Junior Silva's, c5d1815a2).
      let beats = 0;
      heartbeat = setInterval(() => {
        beats += 1;
        if (beats % 3 === 0) res.write(': keep-alive\n\n');
        if (Date.now() - lastWriteAt >= QUIET_MS) onThinkingDelta('\u200b');
      }, 5000);
    }
    const result = await inConversation(scope.chatHash, async () => {
      stop.signal.throwIfAborted();
      const chat = { ...scope, folders: await createChatFolders(scope), metering };
      return runInChat(chat, async () => {
        const files = await saveUploads(chat.folders.uploads, candidates, uploads.files);
        trace = createTrace({ id, key: scope.chatHash, userHash: scope.userHash, query: uploads.instruction, attachments: await conversationUploadPaths(chat.folders.uploads), model: choice.model, provider: choice.provider, thinking: choice.thinking });
        // A chat's messages run one at a time, so what its session files gain now is this message's alone.
        const sessionSizesBefore = await sessionFileSizes(chat.folders.sessions);
        try {
          return await run(chat, id, { instruction: uploads.instruction, files }, onThinkingDelta, trace, choice, stop.signal);
        } finally {
          // Pi's session lines hold every model call. Its live events stand in when they can't be read.
          const fromSession = await requestModelUsage(chat.folders.sessions, sessionSizesBefore).catch(() => undefined);
          metering.pi = fromSession?.models.size ? fromSession : metering.live;
        }
      });
    });
    // LibreChat's meter gets the same count as the usage record, cached input included.
    const usage = openAiUsage(metering.pi.totals) || result.usage;
    await trace.finish({ answer: result.answer, usage }); clearInterval(heartbeat);
    if (streaming) finish(res, id, result.answer, body.stream_options?.include_usage ? usage : undefined);
    else json(res, 200, { id, object: 'chat.completion', model: modelName, choices: [{ index: 0, message: { role: 'assistant', content: result.answer }, finish_reason: 'stop' }], usage });
    // After the answer, in the background.
    void recordPiUsage(metering, 'success');
  } catch (error) {
    clearInterval(heartbeat);
    // A failed or stopped message is recorded too, when its Pi made a model call.
    void recordPiUsage(metering, stop.signal.aborted ? 'stopped' : 'failed', error);
    await trace?.finish({ error: error.message }); console.error('[junior-de-saram]', error.message);
    // A fixed text for the user: the time limit, a file that is too big, a busy server, or the general sentence.
    const message = failureText(error, { maxFileBytes: maxFile, maxBodyBytes: MAX_BODY });
    // LibreChat shows an error status in a red box. A message that was too big and asked for a stream gets its
    // text as a normal answer instead, which the chat shows as text (request-body.mjs).
    if (!res.headersSent && Number(error.status) === 413 && error.streaming) { const streamId = `chatcmpl-${randomUUID()}`; startChatStream(res, streamId); finish(res, streamId, message); return; }
    if (res.headersSent) { if (!res.writableEnded) { delta(res, `chatcmpl-${randomUUID()}`, 'content', message); res.end('data: [DONE]\n\n'); } }
    else json(res, error.status || 500, { error: { message, type: agent.errorType } });
  }
});
await startGateway();
server.listen(port, '0.0.0.0', () => {
  console.log(`junior-de-saram listening on ${port}`);
  const refresh = () => syncCatalog().then((result) => console.log('[de-saram-catalog]', JSON.stringify(result))).catch((error) => console.error('[de-saram-catalog]', error.message));
  setTimeout(refresh, 10000).unref();
  setInterval(refresh, 10 * 60 * 1000).unref();
});
