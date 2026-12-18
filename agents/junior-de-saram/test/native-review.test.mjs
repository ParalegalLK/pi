import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

// The reviewer needs python3 with python-docx and PyMuPDF (and pdf2docx for PDF targets),
// as in the bridge image. Tools run on temporary folders in native developer mode.
const run = promisify(execFile);
const root = await mkdtemp(path.join(tmpdir(), 'de-saram-review-'));
const uploads = path.join(root, 'uploads');
Object.assign(process.env, {
  DS_NATIVE_DEV: '1',
  JUNIOR_DE_SARAM_DATA_ROOT: root,
  JUNIOR_DE_SARAM_UPLOAD_ROOT: uploads,
  JUNIOR_DE_SARAM_ARTIFACT_ROOT: path.join(root, 'artifacts'),
  JUNIOR_DE_SARAM_WORKSPACE_ROOT: path.join(root, 'workspace'),
  JUNIOR_DE_SARAM_ARTIFACT_SECRET: 'test-artifact-secret',
});
await Promise.all(['uploads', 'artifacts', 'workspace'].map((folder) => mkdir(path.join(root, folder), { recursive: true })));
const { prepareReviewDocumentSet, recordReviewCheckpointOutcome, finalizeReviewDocument, reviewToolResult, clauseInventory } = await import('../core/native-review.mjs');
const { rememberPreview } = await import('../core/preview-delivery.mjs');
test.after(() => rm(root, { recursive: true, force: true }));

const categories = [
  { name: 'Unlawful or unenforceable', color: 'red' },
  { name: 'Material commercial risk', color: 'orange' },
  { name: 'Negotiation point', color: 'yellow' },
];
const ipFinding = { clause_number: '6.1', anchor_text: 'The Developer assigns all source code, tools and deliverables to the Client immediately.', classification: 'Material commercial risk', severity: 'high', title: 'No background IP carve-out', explanation: 'The wording captures existing tools.', recommendation: 'Exclude background IP and license it only as needed.', authority_urls: ['https://www.example.lk/intellectual-property-act'] };

async function upload(name, contents) {
  const file = path.join(uploads, name);
  await writeFile(file, contents);
  return file;
}
async function python(source, ...args) {
  return (await run('python3', ['-c', source, ...args])).stdout;
}
const agreement = () => upload(`agreement-${Math.random().toString(16).slice(2)}.txt`, '1. Scope\nThe Developer shall deliver the application.\n\n6.1 Intellectual Property\nThe Developer assigns all source code, tools and deliverables to the Client immediately.\n\n13.3 Liability\nThe Developer has unlimited liability for all losses.\n');

test('a review waits for the evidence checkpoint, then accepts only source-anchored findings', async () => {
  const primary = await agreement();
  const annexure = await upload('Annexure A.txt', 'The Developer’s existing framework and reusable tools are background intellectual property.\n');
  const prepared = await prepareReviewDocumentSet({ file_paths: [primary, annexure], user_context: 'Protect the Developer.' });
  assert.deepEqual(prepared.review_targets.map((target) => target.file), [primary]);
  assert.equal(prepared.documents.find((document) => document.path === annexure).role, 'supporting');
  assert.match(await readFile(prepared.document_packet, 'utf8'), /background intellectual property/);
  assert.ok(prepared.clause_inventory.some((clause) => clause.clause_number === '6.1'));
  assert.ok(prepared.review_context_file.startsWith(process.env.JUNIOR_DE_SARAM_ARTIFACT_ROOT), 'review state lives where Pi cannot write');

  const findings = [ipFinding, { clause_number: '99', anchor_text: 'This wording does not occur in the document.', classification: 'Negotiation point', title: 'Unsupported', explanation: 'x', recommendation: 'y' }];
  const waiting = await finalizeReviewDocument({ review_context_file: prepared.review_context_file, categories, perspective: 'Developer', findings });
  assert.equal(waiting.completion, 'review-awaiting-evidence-checkpoint');
  await recordReviewCheckpointOutcome({ review_context_file: prepared.review_context_file, outcome: 'review_normally', user_response: 'review normally' });

  const result = await finalizeReviewDocument({ review_context_file: prepared.review_context_file, categories, perspective: 'Developer', findings });
  assert.equal(result.accepted.length, 1);
  assert.equal(result.rejected.length, 1);
  const [review] = result.reviews;
  assert.equal(review.annotation_coverage.annotated_count, 1);
  assert.ok((await readFile(review.reviewed_docx.file_path)).subarray(0, 2).equals(Buffer.from('PK')));
  const report = await readFile(review.review_markdown.file_path, 'utf8');
  assert.match(report, /No background IP carve-out/);
  assert.match(report, /orange: Material commercial risk/);
  assert.match(report, /\[\[1\]\]\(https:\/\/www\.example\.lk\/intellectual-property-act\)/);

  const forPi = reviewToolResult(result);
  assert.doesNotMatch(forPi.text, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'Pi never sees local paths');
  assert.doesNotMatch(forPi.text, /:::artifact/);
  assert.equal(JSON.parse(forPi.text).rejected[0].clause_number, '99');
});

test('heading-only anchors are rejected unless they mark a documented missing protection; issue keys consolidate', async () => {
  const primary = await agreement();
  const prepared = await prepareReviewDocumentSet({ file_path: primary, user_context: 'Immediate review please.' });
  assert.equal(prepared.checkpoint.status, 'not_required');
  const base = { clause_number: '6.1', issue_key: 'background-ip', classification: 'Material commercial risk', title: 'Background IP', explanation: 'The agreement lacks a carve-out.', recommendation: 'Add a carve-out.' };
  const result = await finalizeReviewDocument({
    review_context_file: prepared.review_context_file, categories, perspective: 'Developer',
    findings: [
      { ...base, anchor_text: '6.1 Intellectual Property' },
      { ...base, anchor_text: '6.1 Intellectual Property', missing_protection: true, placement_reason: 'The IP clause is where the carve-out belongs.' },
      { ...base, anchor_text: ipFinding.anchor_text, title: 'Duplicate' },
    ],
  });
  assert.equal(result.rejected.length, 1);
  assert.match(result.rejected[0].reason, /heading only/i);
  assert.equal(result.accepted.length, 1);
  assert.equal(result.accepted[0].missing_protection, true);
});

test('every review target receives its own annotated deliverable', async () => {
  const first = await upload('service-agreement.txt', '6.1 Ownership\nThe Supplier assigns all existing tools to the Client.\n');
  const second = await upload('data-processing-agreement.txt', '4.2 Liability\nThe Processor has unlimited liability for all losses.\n');
  const annexure = await upload('Annex B.txt', 'Annex B sets operational service levels only.\n');
  const prepared = await prepareReviewDocumentSet({ file_paths: [first, second, annexure], user_context: 'Protect the Supplier.' });
  assert.deepEqual(prepared.review_targets.map((target) => target.filename), ['service-agreement.txt', 'data-processing-agreement.txt']);
  await recordReviewCheckpointOutcome({ review_context_file: prepared.review_context_file, outcome: 'skip', user_response: 'skip' });
  const result = await finalizeReviewDocument({
    review_context_file: prepared.review_context_file, categories, perspective: 'Supplier',
    findings: [
      { target_id: 'review-target-1', clause_number: '6.1', anchor_text: 'The Supplier assigns all existing tools to the Client.', classification: 'Material commercial risk', title: 'Background IP', explanation: 'Captures existing tools.', recommendation: 'Carve out background IP.' },
      { target_id: 'review-target-2', clause_number: '4.2', anchor_text: 'The Processor has unlimited liability for all losses.', classification: 'Negotiation point', title: 'Unlimited liability', explanation: 'No cap.', recommendation: 'Add a cap.' },
    ],
  });
  assert.equal(result.reviews.length, 2);
  assert.ok(result.reviews.every((review) => review.annotation_coverage.annotated_count === 1));
  assert.deepEqual(result.reviews.map((review) => review.reviewed_docx.filename), ['Reviewed_service-agreement.docx', 'Reviewed_data-processing-agreement.docx']);
});

test('an original DOCX keeps its formatting and receives Junior De Saram comments in body and table clauses', async () => {
  const source = path.join(uploads, 'agreement.docx');
  await python([
    'from docx import Document', 'import sys', 'd=Document()',
    "d.sections[0].footer.paragraphs[0].text='Original confidential footer'",
    "d.add_paragraph('6.1 Intellectual Property')",
    "d.add_paragraph('The Developer assigns all source code, tools and deliverables to the Client immediately.')",
    't=d.add_table(rows=1, cols=1)', "t.cell(0,0).text='13.3 The Developer has unlimited liability for all losses.'",
    'd.save(sys.argv[1])',
  ].join('\n'), source);
  const prepared = await prepareReviewDocumentSet({ file_path: source, user_context: 'Protect the Developer. Immediate review.' });
  const result = await finalizeReviewDocument({
    review_context_file: prepared.review_context_file, categories, perspective: 'Developer',
    findings: [ipFinding, { clause_number: '13.3', anchor_text: 'The Developer has unlimited liability for all losses.', classification: 'Unlawful or unenforceable', title: 'Unlimited liability', explanation: 'No cap.', recommendation: 'Add a proportionate cap.' }],
  });
  assert.equal(result.reviews[0].annotation_coverage.annotated_count, 2);
  const parts = JSON.parse(await python([
    'import json, sys, zipfile', 'z=zipfile.ZipFile(sys.argv[1])',
    "print(json.dumps({n: z.read(n).decode() for n in ('word/comments.xml','word/footer1.xml')}))",
  ].join('\n'), result.reviews[0].reviewed_docx.file_path));
  assert.match(parts['word/comments.xml'], /captures existing tools/);
  assert.match(parts['word/comments.xml'], /No cap/);
  assert.match(parts['word/comments.xml'], /w:author="Junior De Saram"/);
  assert.match(parts['word/footer1.xml'], /Original confidential footer/);
});

test('a PDF review target is reconstructed as an annotated DOCX with a formatting notice', async () => {
  const source = path.join(uploads, 'lease.pdf');
  await python([
    'import fitz, sys', 'd=fitz.open()', 'p=d.new_page()',
    "p.insert_text((72,72), '7.2 Termination')",
    "p.insert_text((72,96), 'The Landlord may terminate this lease without notice.')",
    'd.save(sys.argv[1])',
  ].join('\n'), source);
  const prepared = await prepareReviewDocumentSet({ file_path: source, user_context: 'Protect the Tenant. Chat-only is fine.' });
  const result = await finalizeReviewDocument({
    review_context_file: prepared.review_context_file, categories, perspective: 'Tenant',
    findings: [{ clause_number: '7.2', anchor_text: 'The Landlord may terminate this lease without notice.', classification: 'Material commercial risk', title: 'Termination without notice', explanation: 'The tenant has no time to vacate.', recommendation: 'Require reasonable written notice.' }],
  });
  assert.equal(result.reviews[0].annotation_coverage.annotated_count, 1);
  assert.match(result.reviews[0].annotation_coverage.formatting_notice, /PDF layout/);
});

test('categories are required and review state outside the bridge-only folder is refused', async () => {
  const primary = await agreement();
  const prepared = await prepareReviewDocumentSet({ file_path: primary, user_context: 'Immediate review.' });
  await assert.rejects(finalizeReviewDocument({ review_context_file: prepared.review_context_file, categories: categories.slice(0, 2), findings: [ipFinding] }), /three distinct names/);
  await assert.rejects(finalizeReviewDocument({ review_context_file: prepared.review_context_file, categories, findings: [{ ...ipFinding, classification: 'Undeclared' }] }), /declared category/);
  const forged = path.join(process.env.JUNIOR_DE_SARAM_WORKSPACE_ROOT, 'review-context.json');
  await writeFile(forged, JSON.stringify({ targets: [], checkpoint: { required: true, status: 'completed' } }));
  await assert.rejects(finalizeReviewDocument({ review_context_file: forged, categories, findings: [ipFinding] }));
  await assert.rejects(recordReviewCheckpointOutcome({ review_context_file: forged, outcome: 'skip' }));
});

test('clause inventory and multi-preview delivery', () => {
  assert.ok(clauseInventory('1. Scope\nText.\n6.1 IP\nMore text.').length >= 2);
  const previews = new Map();
  rememberPreview(previews, { previews: [{ preview_key: 'a', artifact_markup: ':::artifact{a}\n:::' }, { preview_key: 'b', artifact_markup: ':::artifact{b}\n:::' }] }, 'de-saram-legal__review_finalize_document');
  assert.deepEqual([...previews.keys()], ['a', 'b']);
  assert.ok([...previews.values()].every((item) => item.published));
});

test('parser Markdown becomes anchorable plain text; tracked edits stay context only', async () => {
  const { reviewTextFromMarkdown } = await import('../../../bridge/core/document-text.mjs');
  const { text, context } = reviewTextFromMarkdown('[Page 1/2]\n\n## 4. Payment\n\nThe Buyer shall pay **within 30 days** \\(net\\).\n\n| Clause | Term |\n| --- | --- |\n| 4.2 | Interest accrues at [2%](https://x.example) monthly |\n\n# Edit History\n\nDeleted: The Buyer may pay at any time.\n\n# Comments\n\nNo comments were found.');
  assert.match(text, /^4\. Payment$/m);
  assert.match(text, /The Buyer shall pay within 30 days \(net\)\./);
  assert.match(text, /^Interest accrues at 2% monthly$/m);
  assert.doesNotMatch(text, /Page 1\/2|\||---|may pay at any time/);
  assert.match(context, /may pay at any time/);
});

test('documents are read by the configured parser, once per file for the reviews and document_read together, and a parser failure stops the review', async () => {
  const http = await import('node:http');
  const calls = [];
  let fail = false;
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('latin1');
    calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, length: req.headers['content-length'], chunked: req.headers['transfer-encoding'] });
    const json = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.method === 'POST' && req.url === '/parser/v1/uploads') {
      assert.match(body, /name="anonymizer"\r\n\r\nfalse/);
      assert.match(body, /name="require_complete"\r\n\r\ntrue/);
      assert.match(body, /filename="document\.docx"/);
      return json(202, { id: 'a'.repeat(32), status: 'queued' });
    }
    if (req.method === 'GET' && req.url === `/parser/v1/uploads/${'a'.repeat(32)}`) return json(200, fail ? { status: 'error', error_code: 'extraction_failed' } : { status: 'ready' });
    if (req.method === 'GET' && req.url.endsWith('/markdown')) { res.writeHead(200); return res.end('[Page 1/1]\n\n## 9. Termination\n\nThe Landlord may terminate this lease on seven days notice.\n\n# Edit History\n\nDeleted: thirty days\n\n# Comments\n\nNo comments were found.'); }
    if (req.method === 'DELETE') return json(200, { ok: true });
    json(404, {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.DESARAM_PARSER_URL = `http://127.0.0.1:${server.address().port}/parser/`;
  process.env.DESARAM_PARSER_KEY = 'parser-test-key';
  process.env.DESARAM_PARSER_POLL_MS = '10';
  try {
    const lease = await upload('lease.docx', Buffer.from('PK\x03\x04 bytes the fake parser never opens'));
    const prepared = await prepareReviewDocumentSet({ file_path: lease, user_context: 'Protect the Tenant. Immediate review.' });
    assert.equal(prepared.documents[0].extraction, 'document-parser');
    assert.equal(prepared.documents[0].has_tracked_edits_or_comments, true);
    assert.equal(calls.filter((call) => call.method === 'POST').length, 1, 'each document is extracted once');
    assert.ok(calls.every((call) => call.auth === 'Bearer parser-test-key'));
    assert.ok(calls.find((call) => call.method === 'POST').length && !calls.find((call) => call.method === 'POST').chunked, 'the parser requires a Content-Length');
    assert.ok(calls.some((call) => call.method === 'DELETE'), 'the parser job is deleted');
    const packet = await readFile(prepared.document_packet, 'utf8');
    assert.match(packet, /context only; not anchorable/);
    assert.ok(prepared.clause_inventory.some((clause) => clause.clause_number === '9'));
    const result = await finalizeReviewDocument({
      review_context_file: prepared.review_context_file, categories, perspective: 'Tenant',
      findings: [
        { clause_number: '9', anchor_text: 'The Landlord may terminate this lease on seven days notice.', classification: 'Material commercial risk', title: 'Short notice', explanation: 'Seven days is too short.', recommendation: 'Require thirty days.' },
        { clause_number: '9', anchor_text: 'Deleted: thirty days', classification: 'Negotiation point', title: 'Deleted wording', explanation: 'x', recommendation: 'y' },
      ],
    });
    assert.equal(result.accepted.length, 1);
    assert.equal(result.rejected.length, 1, 'deleted tracked wording is not anchorable');

    // The reading is saved per file (bridge/core/document-text.mjs parsedMarkdown), so a second review of the same
    // file, and document_read before a review, make no new parser run (O5.3).
    const posts = () => calls.filter((call) => call.method === 'POST').length;
    await prepareReviewDocumentSet({ file_path: lease, user_context: 'Protect the Tenant. Immediate review.' });
    assert.equal(posts(), 1, 'a second review of the same file reuses its reading');
    const { readDocument } = await import('../../../bridge/services/document-parser.mjs');
    const notice = await upload('notice.docx', Buffer.from('PK\x03\x04 a notice the fake parser never opens'));
    const read = await readDocument({ file_path: notice });
    assert.deepEqual([read.read_by, read.reused], ['document-parser', false]);
    assert.match(await readFile(read.markdown_path, 'utf8'), /seven days notice/);
    const reviewed = await prepareReviewDocumentSet({ review_file_paths: [notice], user_context: 'Immediate review.' });
    assert.equal(reviewed.documents[0].extraction, 'document-parser');
    assert.equal(posts(), 2, 'document_read and the review of the same file share one parser run');

    fail = true;
    const other = await upload('other.docx', Buffer.from('PK\x03\x04 a file the parser has not read yet'));
    await assert.rejects(prepareReviewDocumentSet({ file_path: other, user_context: 'Immediate review.' }), /could not extract complete text/);
  } finally {
    delete process.env.DESARAM_PARSER_URL; delete process.env.DESARAM_PARSER_KEY;
    server.close();
  }
});
