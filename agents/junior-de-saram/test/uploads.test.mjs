import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { newChat } from './chat.mjs';

process.env.JUNIOR_DE_SARAM_ATTACHMENT_ORIGINS = 'http://api:3080';
const { conversationKey, conversationUploadPaths, fileCandidates, piPrompt, saveUploads, textUploads } = await import('../core/uploads.mjs');

test('Upload as Text keeps the request outside the saved document, including multiple attachments', async () => {
  const { uploads } = (await newChat('a', 'upload-text')).folders;
  const message = 'Attached document(s):\n```md\n# "main.pdf"\nMain clauses\n\n---\n\n# "annex.docx"\nAnnex details\n```\nDraft an email about the IP risks in both documents.';
  const extracted = textUploads([{ role: 'user', content: message }]);
  assert.equal(extracted.instruction, 'Draft an email about the IP risks in both documents.');
  assert.equal(extracted.files.length, 2);
  const files = await saveUploads(uploads, [], extracted.files);
  assert.equal(files.length, 2);
  assert.equal(await readFile(files[0], 'utf8'), 'Main clauses');
  assert.match(piPrompt(extracted.instruction, files, '/workspace'), /Draft an email about the IP risks in both documents\./);
  assert.match(piPrompt(extracted.instruction, files, '/workspace'), /The user supplied these local document files/);
  assert.deepEqual(await saveUploads(uploads, [], extracted.files), []);
  assert.equal((await conversationUploadPaths(uploads)).length, 2);
});

test('Upload to Provider receives current-turn files, keeps original bytes and deduplicates later turns', async () => {
  const { uploads } = (await newChat('a', 'upload-provider')).folders;
  const oldFile = { file_id: 'old', url: 'data:application/pdf;base64,b2xk', filename: 'old.pdf' };
  const current = { file_id: 'current', url: 'data:application/pdf;base64,JVBERi0=', filename: 'agreement.pdf' };
  const body = { messages: [{ role: 'user', files: [oldFile] }, { role: 'assistant', content: 'Earlier answer' }, { role: 'user', content: 'Review this as the developer', files: [current] }] };
  const candidates = fileCandidates(body);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].sourceId, 'current');
  const files = await saveUploads(uploads, candidates, []);
  assert.equal(files.length, 1);
  assert.equal((await readFile(files[0])).toString(), '%PDF-');
  assert.deepEqual(await saveUploads(uploads, candidates, []), []);
  assert.equal(textUploads(body.messages).instruction, 'Review this as the developer');
  const next = await saveUploads(uploads, [{ sourceId: 'new', url: 'data:application/pdf;base64,bmV3', name: 'agreement.pdf' }], []);
  assert.equal(next.length, 1);
  assert.notEqual(next[0], files[0]);
});

test('HTTP provider files use the allowlisted origin and other users have separate directories', async () => {
  const { uploads } = (await newChat('a', 'upload-http')).folders;
  const fetcher = async (url, options) => {
    assert.equal(url.origin, 'http://api:3080');
    assert.equal(options.redirect, 'error');
    return new Response(Buffer.from('provider document'), { status: 200, headers: { 'content-type': 'application/pdf' } });
  };
  const files = await saveUploads(uploads, [{ url: 'http://api:3080/api/files/test', name: 'source.pdf', sourceId: 'a' }], [], fetcher);
  assert.equal((await readFile(files[0])).toString(), 'provider document');
  await assert.rejects(saveUploads(uploads, [{ url: 'http://other:3080/private', name: 'source.pdf' }], [], fetcher), /not allowlisted/);
  assert.equal((await readdir(uploads)).filter((name) => !name.startsWith('.')).length, 1);
  const key = (user, chat) => conversationKey({ headers: { 'x-librechat-user-id': user, 'x-librechat-conversation-id': chat } }, {});
  assert.notEqual(key('a'.repeat(24), 'shared-chat'), key('b'.repeat(24), 'shared-chat'), 'the same chat ID of two users');
  assert.throws(() => key('user-one', 'shared-chat'), /no valid user ID/);
  for (const chat of ['', 'new', '../etc']) assert.throws(() => key('a'.repeat(24), chat), /no valid chat ID/);
});
