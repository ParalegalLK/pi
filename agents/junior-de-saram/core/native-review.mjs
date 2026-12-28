// Source-anchored legal document review, ported from the Junior Silva reviewer
// (ParalegalLK/pi, junior-silva/core/native-review.mjs) for Junior De Saram.
//
// Pi coordinates the review. These tools prepare an evidence packet and clause
// inventory, gate finalisation on a user-controlled evidence checkpoint, reject
// findings that are not anchored in the source, and render one annotated DOCX and
// Markdown report per review target. Review state and outputs are written only to
// the chat's artifacts folder, which Pi's sandbox can read but not change.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { publishArtifact } from "./artifacts.mjs";
import { currentChat, readChatFile, readChatText, updateChatFile } from "../../../bridge/core/chat-scope.mjs";
import { buildReviewPacket, extractDocument, reviewFormats } from "./document-text.mjs";
import { renderReviewDocx } from "./review-render.mjs";


const DIMENSIONS = [
	["rights, duties and performance", ["shall", "must", "obligation", "performance", "deliver", "service level"]],
	["money, pricing and value exchange", ["payment", "fee", "price", "invoice", "charge", "cost", "interest"]],
	["acceptance, quality and operational control", ["acceptance", "reject", "quality", "standard", "approval", "warranty"]],
	["ownership, data, assets and control", ["intellectual property", "source code", "ownership", "licence", "license", "data", "deliverable"]],
	["liability, indemnity, insurance and risk allocation", ["liability", "indemn", "damages", "loss", "insurance", "limitation"]],
	["remedies, dispute leverage and enforcement", ["remedy", "breach", "suspend", "withhold", "injunction", "dispute", "court"]],
	["duration, termination, transition and exit", ["term", "terminate", "termination", "notice", "transition", "handover", "expiry"]],
	["confidentiality, privacy, regulatory and security obligations", ["confidential", "privacy", "security", "personal data", "regulatory", "compliance"]],
	["governance, change, assignment and procedural enforceability", ["amend", "change", "assign", "assignment", "governing law", "entire agreement", "waiver"]],
];

async function inputFile(filename) {
	const file = await readChatFile(filename);
	if (!reviewFormats.has(path.extname(file.name).toLowerCase())) throw new Error(`${file.name} has an unsupported file type for review`);
	return file;
}

async function operationDirectory(prefix) {
	const id = `${prefix}-${randomUUID()}`;
	const directory = path.join(currentChat().folders.artifacts, id);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	return { id, directory };
}

async function saveJson(directory, filename, value) {
	const destination = path.join(directory, filename);
	await writeFile(destination, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	return destination;
}

function safeName(value, fallback) {
	return String(value || "").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+/, "").slice(0, 120) || fallback;
}

function normalized(value) {
	return String(value || "").replace(/[*_`]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

function wordSet(value) {
	return new Set(normalized(value).split(/[^a-z0-9]+/).filter((item) => item.length > 2));
}

function hasSourceAnchor(source, anchor) {
	const sourceText = normalized(source);
	const target = normalized(anchor);
	if (target.length < 12) return false;
	if (sourceText.includes(target)) return true;
	const sourceWords = wordSet(sourceText);
	const targetWords = wordSet(target);
	const overlap = [...targetWords].filter((word) => sourceWords.has(word)).length;
	return overlap >= Math.max(5, Math.ceil(targetWords.size * 0.8));
}

function clauseNumber(line) {
	const match = /^\s*((?:\d+)(?:\.\d+){0,5}[.)]?)\s+/.exec(line);
	return match?.[1]?.replace(/[.)]$/, "") || "";
}

function requiresEvidenceCheckpoint(userContext) {
	// An explicit immediate/chat-only request intentionally opts out. All other
	// substantive reviews receive one user-controlled evidence checkpoint.
	return !/\b(?:immediate(?:ly)?|chat[ -]?only|without (?:questions|follow-?up)|no follow-?up)\b/i.test(String(userContext || ""));
}

export function clauseInventory(text) {
	const clauses = [];
	let current;
	for (const raw of String(text || "").replace(/\r\n/g, "\n").split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		const number = clauseNumber(line);
		const heading = /^[A-Z][A-Z\s,&/-]{4,}$/.test(line);
		if (number || heading) {
			if (current?.text) clauses.push(current);
			current = { clause_number: number || "N/A", heading: line.replace(/^\s*(?:\d+(?:\.\d+)*[.)]?)\s*/, ""), text: line };
		} else if (current) {
			current.text = `${current.text}\n${line}`;
		} else {
			current = { clause_number: "N/A", heading: "", text: line };
		}
	}
	if (current?.text) clauses.push(current);
	if (!clauses.length && String(text || "").trim()) clauses.push({ clause_number: "N/A", heading: "", text: String(text).trim() });
	return clauses.map((item, index) => ({ ...item, index: index + 1, anchor_text: item.text.slice(0, 1600) }));
}

function coverage(clauses) {
	return DIMENSIONS.map(([dimension, terms]) => {
		const evidence = clauses.filter((clause) => terms.some((term) => normalized(clause.text).includes(term)))
			.map((clause) => clause.clause_number).filter((item, position, values) => values.indexOf(item) === position);
		return { dimension, status: evidence.length ? "addressed" : "not_present", evidence_clause_numbers: evidence };
	});
}

function normalisedFinding(value, inventory, source, categories) {
	const item = value && typeof value === "object" ? value : {};
	const anchor = String(item.anchor_text || item.issue_text || item.flagged_clause || "").trim();
	const matchingClause = inventory.find((clause) => hasSourceAnchor(clause.text, anchor));
	const missingProtection = item.missing_protection === true || String(item.missing_protection || "").toLowerCase() === "true";
	const anchorWithoutNumber = normalized(anchor).replace(/^\d+(?:\.\d+)*\s+/, "");
	const headingText = String(matchingClause?.heading || "").trim();
	const likelyHeading = headingText.length <= 180 && !/[.!?;]/.test(headingText) && !/\b(?:shall|must|may|will|agrees?|liable|assigns?|pays?|provides?)\b/i.test(headingText);
	const headingOnly = likelyHeading && (normalized(anchor) === normalized(headingText) || anchorWithoutNumber === normalized(headingText));
	const authorityUrls = Array.isArray(item.authority_urls) ? item.authority_urls.filter((url) => typeof url === "string" && /^https?:\/\//i.test(url)) : [];
	const selectedCategory = categories?.find((entry) => normalized(entry.name) === normalized(item.classification || item.category));
	return {
		accepted: hasSourceAnchor(source, anchor) && (!headingOnly || missingProtection),
		rejection_reason: headingOnly && !missingProtection
			? "The proposed source anchor is a heading only. Select the operative wording beneath it, or mark it as a missing protection and explain why this is the appropriate placement point."
			: "The proposed source anchor was not found reliably in the review document.",
		finding: {
			id: createHash("sha256").update(`${normalized(anchor)}\0${normalized(item.explanation)}`).digest("hex").slice(0, 16),
			issue_key: String(item.issue_key || "").trim(),
			clause_number: String(item.clause_number || matchingClause?.clause_number || "N/A"),
			anchor_text: anchor,
			missing_protection: missingProtection,
			placement_reason: String(item.placement_reason || item.anchor_rationale || "").trim(),
			category: String(item.category || item.review_axis || "commercial").toLowerCase() === "legal" ? "legal" : "commercial",
			classification: selectedCategory?.name || String(item.classification || "negotiation point"),
			color: selectedCategory?.color,
			severity: String(item.severity || item.commercial_impact || item.compliance_status || "negotiation point").toLowerCase(),
			title: String(item.title || item.legal_concept || "Contractual risk").trim(),
			explanation: String(item.explanation || "").trim(),
			recommendation: String(item.recommendation || item.suggestion || "").trim(),
			authority_urls: authorityUrls,
		},
	};
}

function findingDeduplicationKey(finding) {
	const issueKey = normalized(finding?.issue_key);
	return issueKey ? `issue:${issueKey}` : `${normalized(finding?.anchor_text)}\0${finding?.classification || ""}`;
}

function likelySupporting(filename) {
	return /(?:annex(?:ure)?|appendix|schedule|exhibit|attachment|support(?:ing)?|evidence|correspondence|notice|invoice|statement)/i.test(path.basename(filename));
}

function requestedPaths(args) {
	const values = [
		...(Array.isArray(args.file_paths) ? args.file_paths : []),
		...(Array.isArray(args.review_file_paths) ? args.review_file_paths : []),
		...(Array.isArray(args.supporting_file_paths) ? args.supporting_file_paths : []),
		...(args.file_path ? [args.file_path] : []),
		...(args.primary_file_path ? [args.primary_file_path] : []),
	];
	return [...new Set(values.map((value) => path.resolve(String(value || "").trim())).filter((value) => value !== path.resolve("")))];
}

function targetSelection(args, files) {
	const explicitTargets = new Set([
		...(Array.isArray(args.review_file_paths) ? args.review_file_paths : []),
		...(args.primary_file_path ? [args.primary_file_path] : []),
	].map((item) => path.resolve(item)));
	const explicitSupporting = new Set((Array.isArray(args.supporting_file_paths) ? args.supporting_file_paths : []).map((item) => path.resolve(item)));
	const hasExplicitTargets = explicitTargets.size > 0;
	return files.map((file) => {
		const role = explicitSupporting.has(file.absolute) ? "supporting"
			: explicitTargets.has(file.absolute) ? "review_target"
			: hasExplicitTargets ? "supporting"
			: likelySupporting(file.name) ? "supporting" : "review_target";
		return { ...file, role };
	});
}

async function readDocumentSet(args, operation, onProgress) {
	const requested = requestedPaths(args);
	if (!requested.length) throw new Error("Provide primary_file_path, file_path, file_paths or review_file_paths.");
	onProgress("Reading the supplied legal documents and supporting evidence…");
	const files = targetSelection(args, await Promise.all(requested.map((filename) => inputFile(filename))));
	if (!files.some((file) => file.role === "review_target")) throw new Error("Select at least one document to review.");
	const documents = [];
	for (const [index, file] of files.entries()) {
		onProgress(`Reading ${file.name} (${index + 1} of ${files.length})…`);
		// Each document is extracted once; the packet and clause inventory reuse it.
		const { text, context, method } = await extractDocument(file.absolute, { onProgress });
		if (!text.trim()) throw new Error(`${file.name} did not contain extractable text`);
		documents.push({ path: file.absolute, filename: file.name, sha256: createHash("sha256").update(file.bytes).digest("hex"), role: file.role, extraction: method, characters: text.trim().length, text: text.trim(), context });
	}
	const packetFile = path.join(operation.directory, "document-set.md");
	await writeFile(packetFile, buildReviewPacket(documents), { encoding: "utf8", mode: 0o600 });
	return { documents, packetFile };
}

/**
 * Build the complete evidence packet for a review. This performs no interview:
 * Pi sees the supplied evidence first and only then decides whether a factual
 * question is genuinely necessary.
 */
export async function prepareReviewDocumentSet(args, { onProgress = () => {} } = {}) {
	const operation = await operationDirectory("review-preparation");
	const { documents, packetFile } = await readDocumentSet(args, operation, onProgress);
	onProgress("Mapping every selected review document and checking commercial coverage…");
	const targets = [];
	for (const [index, target] of documents.filter((document) => document.role === "review_target").entries()) {
		const clauses = clauseInventory(target.text);
		const sourceTextFile = path.join(operation.directory, `review-target-${index + 1}-source.txt`);
		await writeFile(sourceTextFile, target.text, { encoding: "utf8", mode: 0o600 });
		targets.push({ id: `review-target-${index + 1}`, file: target.path, filename: target.filename, source_text_file: sourceTextFile, clauses, commercial_coverage: coverage(clauses) });
	}
	const ledger = documents.map(({ text, context, ...document }) => ({ ...document, has_tracked_edits_or_comments: Boolean(context), excerpt: text.slice(0, 1800) }));
	const checkpointRequired = requiresEvidenceCheckpoint(args.user_context);
	const contextFile = await saveJson(operation.directory, "review-context.json", {
		created_at: new Date().toISOString(),
		document_packet: packetFile,
		documents: ledger,
		targets,
		user_context: String(args.user_context || "").trim(),
		checkpoint: {
			required: checkpointRequired,
			status: checkpointRequired ? "pending" : "not_required",
			message: checkpointRequired
				? "Before an annotated review is finalised, give the user one opportunity to provide further relevant evidence or expressly proceed without it."
				: "The user expressly requested an immediate/chat-only review, so no evidence checkpoint is required.",
		},
	});
	const primary = targets[0];
	return {
		operation_id: operation.id,
		review_context_file: contextFile,
		document_packet: packetFile,
		documents: ledger,
		review_targets: targets.map((target) => ({ id: target.id, file: target.file, filename: target.filename })),
		primary_file: primary.file,
		clause_inventory: primary.clauses,
		commercial_coverage: primary.commercial_coverage,
		...(targets.length > 1 ? { other_targets: targets.slice(1).map((target) => ({ id: target.id, filename: target.filename, clause_inventory: target.clauses, commercial_coverage: target.commercial_coverage })) } : {}),
		checkpoint: { required: checkpointRequired, status: checkpointRequired ? "pending" : "not_required" },
		instruction: checkpointRequired
			? "Read document_packet before asking questions or reviewing. Every review target needs its own annotated deliverable; supporting documents may answer earlier questions. Do not invent an answer to any question. Before calling review_finalize_document, ask the user once whether they want to provide more relevant evidence; they may upload it, answer, say 'review normally', or say 'skip'. After an actual later user response, call review_record_checkpoint_outcome. Do not record an outcome in the same turn. Findings must identify target_id when more than one document is selected."
			: "Read document_packet, then complete the source-grounded review. The user expressly requested immediate/chat-only review, so no evidence checkpoint is required.",
	};
}

/** Record the user's actual decision at a review evidence checkpoint. */
export async function recordReviewCheckpointOutcome(args, { onProgress = () => {} } = {}) {
	if (!args.review_context_file) throw new Error("review_context_file is required.");
	const outcome = String(args.outcome || "");
	if (!["review_normally", "skip", "answered"].includes(outcome)) throw new Error("outcome must be review_normally, skip, or answered.");
	onProgress("Recording the user’s review-evidence decision…");
	const checkpoint = {
		required: true,
		status: "completed",
		outcome,
		user_response: String(args.user_response || "").trim().slice(0, 4000),
		completed_at: new Date().toISOString(),
	};
	await updateChatFile(args.review_context_file, (text) => `${JSON.stringify({ ...JSON.parse(text), checkpoint }, null, 2)}\n`, { only: ["artifacts"] });
	return {
		review_context_file: args.review_context_file,
		checkpoint,
		instruction: outcome === "answered"
			? "Use the user's answer and any supplied supporting document. If new documents were supplied, prepare a fresh combined document set before finalising."
			: "The user chose to proceed without further evidence. Complete needed research and finalise the source-grounded review.",
	};
}

function markdownReview(title, perspective, accepted, categories = []) {
	return `${[
		`# ${title}`, "", `**Protected party:** ${perspective}`, "",
		...(categories.length ? ["## Review categories", "", ...categories.map((entry) => `- ${entry.color}: ${entry.name}`), ""] : []),
		"## Findings", "",
		...accepted.flatMap((item, index) => [
			`### ${index + 1}. ${item.title} — Clause ${item.clause_number}`, "",
			`**Source clause:** ${item.anchor_text}`, "",
			...(item.missing_protection ? [`**Placement rationale:** ${item.placement_reason || "This is the closest relevant insertion point for the missing protection."}`, ""] : []),
			`**Category:** ${item.classification}; **severity:** ${item.severity}`, "",
			item.explanation || "Further legal/commercial explanation is required.", "",
			`**Recommended protection:** ${item.recommendation || "Specify a negotiated amendment."}`, "",
			...(item.authority_urls.length ? [`**Authorities:** ${item.authority_urls.map((url, position) => `[[${position + 1}]](${url})`).join(" ")}`, ""] : []),
		]),
	].join("\n").trim()}\n`;
}

function findingsForTarget(findings, target, targetCount, categories) {
	const accepted = [];
	const rejected = [];
	const seen = new Set();
	for (const candidate of findings) {
		const requestedTarget = String(candidate?.target_id || candidate?.target_file || "").trim();
		if (requestedTarget && requestedTarget !== target.id && path.resolve(requestedTarget) !== path.resolve(target.file)) continue;
		const result = normalisedFinding(candidate, target.clauses, target.source, categories);
		if (!result.accepted) {
			// An unlabelled finding is tried against every target; report it only where it was the sole target.
			if (!requestedTarget && targetCount > 1) continue;
			rejected.push({ finding: result.finding, reason: result.rejection_reason });
			continue;
		}
		const key = findingDeduplicationKey(result.finding);
		if (!seen.has(key)) {
			seen.add(key);
			accepted.push(result.finding);
		}
	}
	return { accepted, rejected };
}

// LibreOffice turns a .doc or .odt target into a DOCX, so the annotated copy keeps its formatting.
function convertToDocx(source, directory) {
	return new Promise((resolve) => {
		const profile = `file://${path.join("/tmp", `lo-review-${randomUUID()}`)}`;
		execFile("soffice", [`-env:UserInstallation=${profile}`, "--headless", "--convert-to", "docx", "--outdir", directory, source], { timeout: 180_000 }, (error) => {
			const converted = path.join(directory, `${path.basename(source, path.extname(source))}.docx`);
			resolve(error ? undefined : converted);
		});
	});
}

function validCategories(categories) {
	if (!Array.isArray(categories) || categories.length !== 3) return false;
	const names = categories.map((entry) => normalized(entry?.name));
	const colors = categories.map((entry) => normalized(entry?.color));
	return names.every(Boolean) && new Set(names).size === 3 && new Set(colors).size === 3 && colors.every((color) => ["red", "orange", "yellow"].includes(color));
}

/** Validate source-grounded findings and create the final DOCX + Markdown review deliverables. */
export async function finalizeReviewDocument(args, { onProgress = () => {} } = {}) {
	if (!args.review_context_file) throw new Error("review_context_file is required; first use review_prepare_document_set.");
	if (!Array.isArray(args.findings) || !args.findings.length) throw new Error("findings must be a non-empty array.");
	const { categories } = args;
	if (!validCategories(categories)) throw new Error("categories must contain three distinct names and the colors red, orange and yellow exactly once.");
	for (const finding of args.findings) {
		if (!categories.some((entry) => normalized(entry.name) === normalized(finding?.classification || finding?.category))) throw new Error("Each finding must reference one declared category name in classification.");
	}
	const context = JSON.parse(await readChatText(args.review_context_file, { only: ["artifacts"] }));
	if (context.checkpoint?.required && context.checkpoint.status !== "completed") {
		return {
			completion: "review-awaiting-evidence-checkpoint",
			review_context_file: args.review_context_file,
			checkpoint: context.checkpoint,
			instruction: "Do not finalise yet. Ask the user whether they have further relevant agreements, correspondence, notices, policies, records, or evidence to provide. They may upload it, answer a focused question, say 'review normally', or say 'skip'. Wait for the actual user response, then call review_record_checkpoint_outcome before retrying finalisation.",
		};
	}
	const targets = await Promise.all((context.targets || []).map(async (target) => ({ ...target, source: await readChatText(target.source_text_file, { only: ["artifacts"] }) })));
	if (!targets.length) throw new Error("The review context has no review target; prepare the document set again.");
	onProgress("Validating proposed findings against every selected review document…");
	const grouped = targets.map((target) => ({ target, ...findingsForTarget(args.findings, target, targets.length, categories) }));
	const allAccepted = grouped.flatMap((item) => item.accepted);
	const allRejected = grouped.flatMap((item) => item.rejected);
	if (!allAccepted.length) throw new Error("No findings could be anchored reliably in the selected review documents. Refine exact anchor_text and, for multiple documents, identify target_id.");
	const operation = await operationDirectory("review-final");
	const perspective = String(args.perspective || "Not specified").trim();
	const reviews = [];
	for (const [index, { target, accepted, rejected }] of grouped.entries()) {
		if (!accepted.length) continue;
		const base = safeName(path.basename(target.filename, path.extname(target.filename)), `document-${index + 1}`);
		const title = String(args.title || `Legal Review — ${target.filename}`).trim();
		const findingsFile = await saveJson(operation.directory, `${base}-findings.json`, { source_file: target.file, accepted, rejected, categories });
		const reportFile = path.join(operation.directory, `Legal_Review_${base}.md`);
		await writeFile(reportFile, markdownReview(title, perspective, accepted, categories), { encoding: "utf8", mode: 0o600 });
		const docxFile = path.join(operation.directory, `Reviewed_${base}.docx`);
		onProgress(`Creating the annotated review of ${target.filename}…`);
		// The renderer opens files by path, so it gets copies only the bridge can change.
		const original = await readChatFile(target.file);
		const extension = path.extname(original.name).toLowerCase();
		const sourceCopy = path.join(operation.directory, `source-${index + 1}${extension}`);
		const sourceTextCopy = path.join(operation.directory, `source-text-${index + 1}.txt`);
		await writeFile(sourceCopy, original.bytes, { mode: 0o600 });
		await writeFile(sourceTextCopy, target.source, { encoding: "utf8", mode: 0o600 });
		const converted = [".doc", ".odt"].includes(extension) ? await convertToDocx(sourceCopy, operation.directory) : undefined;
		const render = await renderReviewDocx({ sourceFile: converted || sourceCopy, sourceTextFile: sourceTextCopy, findingsFile, outputFile: docxFile, title, perspective })
			.finally(() => Promise.all([sourceCopy, sourceTextCopy, converted].filter(Boolean).map((file) => rm(file, { force: true }))));
		const annotation = JSON.parse(render.stdout || "{}");
		if (converted) annotation.formatting_notice = annotation.formatting_notice || `The ${extension} original was converted to DOCX for annotation; check the layout against the original.`;
		if (annotation.annotated_count !== accepted.length) {
			const unmatched = (annotation.annotation_ledger || []).filter((item) => item.status !== "annotated").map((item) => `${item.clause_number}: ${item.title}`);
			throw new Error(`Annotation coverage is incomplete for ${target.filename} (${annotation.annotated_count || 0}/${accepted.length}). Refine anchor_text for: ${unmatched.join("; ")}`);
		}
		onProgress(`Publishing the reviewed ${target.filename} and its report…`);
		const reviewedDocx = await publishArtifact(docxFile, { only: ["artifacts"] });
		const reviewMarkdown = await publishArtifact(reportFile, { only: ["artifacts"], preview: false });
		reviews.push({
			target_id: target.id,
			source_filename: target.filename,
			accepted,
			rejected,
			reviewed_docx: reviewedDocx,
			review_markdown: reviewMarkdown,
			annotation_coverage: { total_findings: annotation.total_findings, annotated_count: annotation.annotated_count, formatting_notice: annotation.formatting_notice },
		});
	}
	return { operation_id: operation.id, completion: "review-artifacts-ready", perspective, categories, accepted: allAccepted, rejected: allRejected, reviews };
}

/** What Pi sees: download links, counts and rejections, never local paths or preview HTML. */
export function reviewToolResult(output) {
	if (output?.completion !== "review-artifacts-ready") return { text: JSON.stringify(output) };
	const file = (item) => ({ filename: item.filename, ...(item.download_url ? { download_url: item.download_url } : {}) });
	const compact = {
		completion: output.completion,
		accepted_count: output.accepted.length,
		rejected: output.rejected.map(({ finding, reason }) => ({ clause_number: finding.clause_number, title: finding.title, anchor_text: finding.anchor_text.slice(0, 300), reason })),
		reviews: output.reviews.map((review) => ({
			target_id: review.target_id,
			source_filename: review.source_filename,
			findings: review.accepted.map((finding) => ({ clause_number: finding.clause_number, title: finding.title, classification: finding.classification, severity: finding.severity })),
			reviewed_docx: file(review.reviewed_docx),
			review_markdown: file(review.review_markdown),
			preview_ready: typeof review.reviewed_docx.artifact_markup === "string",
			annotation_coverage: review.annotation_coverage,
		})),
		instruction: "The review deliverables are complete and verified. The response automatically receives every protected download link and the annotated DOCX previews. Summarise the findings by category, note any rejected findings as not source-grounded, report any formatting_notice, and do not expose local paths.",
	};
	return {
		text: JSON.stringify(compact),
		structuredContent: {
			completion: output.completion,
			artifacts: output.reviews.flatMap((review) => [
				{ label: `Reviewed ${review.source_filename} (DOCX with comments)`, download_url: review.reviewed_docx.download_url },
				{ label: `Review report for ${review.source_filename} (Markdown)`, download_url: review.review_markdown.download_url },
			]).filter((item) => item.download_url),
			previews: output.reviews.flatMap((review) => (typeof review.reviewed_docx.artifact_markup === "string" ? [{ preview_key: review.reviewed_docx.preview_key, artifact_markup: review.reviewed_docx.artifact_markup }] : [])),
		},
	};
}
