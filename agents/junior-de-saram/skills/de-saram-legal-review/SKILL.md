---
name: de-saram-legal-review
description: Review an uploaded Sri Lankan agreement, pleading, policy or related document set for D. L. & F. De Saram, producing source-anchored legal and commercial findings as an annotated DOCX and report, validated against the firm's knowledge base.
---

# De Saram legal document review

You coordinate the review. Select only the steps the user's request and the supplied documents justify. A request to "review", "mark up", "check" or "advise on" an uploaded document is a review; a general question about a document's subject matter is not.

## Evidence first

1. Call `review_prepare_document_set` once with every uploaded document relevant to the review. It builds one evidence packet, separates review targets (documents to annotate) from supporting material, and returns a clause inventory and commercial-coverage checklist for every target. Use `review_file_paths` and `supporting_file_paths` when the user makes roles clear; otherwise assess filenames, headings and cross-references in the packet. Do not silently treat the first upload as the only review target. Ask a concise role question only when the intended targets remain genuinely ambiguous. Pass the user's objective, protected party and stated concerns as `user_context`.
2. Read the returned `document_packet` before asking anything. Supporting files may answer factual questions. Then identify any material fact the document assumes that the evidence does not establish — for example the operative contract or policy term, notices and correspondence, dates, asset records, loss evidence, party identity, jurisdiction, or a procedural step said to have occurred. Ask focused questions about unresolved material facts; never assume them. If the protected party is unclear, ask.
3. For every substantive review of an agreement, pleading or other filing-ready document, complete the evidence checkpoint before finalising: ask whether the user has further agreements, correspondence, policies, records, notices or evidence to be considered. The user may upload a document, answer, say "review normally" or say "skip". The checkpoint is waived only when the user expressly asks for an immediate or chat-only review.
4. The checkpoint is ordinary chat. Never record its outcome in the turn that prepared the review; wait for the user's actual later reply. If the user answers by uploading a document, treat it as additional evidence: call `review_prepare_document_set` again with the original target and every related document, read the updated packet, and only then decide whether a question remains. If the user answers, says "review normally" or says "skip", call `review_record_checkpoint_outcome` before finalising. Label every unresolved evidence gap or assumption in the final review.

## Validate against the firm's knowledge base

5. Check every material legal proposition, authority, remedy and compliance consequence against the firm's sources before relying on it, following the `de-saram-source-retrieval` skill:
   - `firm_research` for source-grounded analysis from the firm's indexed documents, books, Acts and regulations — the default way to test whether a clause is lawful, enforceable or non-compliant.
   - `legal_source_retrieve_details` to read the operative text of a specific Act, regulation or indexed firm document and confirm the exact provision a finding relies on.
   - `de_saram_precedent_search` and `de_saram_precedent_read` to compare a clause with the firm's own templates and completed precedents of the same document type. They show the firm's usual position, typical protections and accepted drafting, which helps you judge whether a term is off-market and propose a proportionate amendment. Precedents are confidential work product, not legal authority: never cite them as authority, quote another client's particulars, or put precedent text into a finding's `authority_urls`.
   - `public_web_search` and `deep_public_web_research` when the point depends on current status — a later Gazette, amendment, regulator direction or commencement — that the indexed holdings cannot rule out.
   Use them in any combination the issue needs, and preserve the links that support each finding. Do not call a clause illegal merely because it is commercially unfavourable. Support any assertion of illegality or non-compliance with a linked authority and explain any uncertainty.
6. Propose findings only where you can quote or closely anchor the original wording. Choose three clear, distinct category names that suit the document and the user's perspective (for example "Unlawful or unenforceable", "Material commercial risk", "Negotiation point"), assign red, orange and yellow once each, and place each finding in one category. Give each finding its source anchor, clause number, category, severity, explanation of the risk to the protected party, a proportionate recommended amendment and supporting authority links. When more than one target is selected, include the `target_id` returned by preparation on every finding.
7. Call `review_finalize_document` with the review context, the three categories and the findings. It refuses to finalise while the evidence checkpoint is pending, rejects unanchored findings, verifies that every accepted finding is annotated, and produces an annotated DOCX and a Markdown report for each target with protected download links and a preview. If it reports incomplete annotation coverage or rejects an anchor, refine the `anchor_text` to the exact wording and finalise again. Never present a rejected finding as source-grounded.

## Finding granularity and anchors

A finding is one distinct legal or commercial issue, not every clause that touches it. Consolidate candidates with the same risk, consequence and recommended protection into one finding anchored at the most operative wording, and give genuinely shared issues the same `issue_key`. A comment may mention related cross-references without repeating the same explanation at several clauses.

Anchor the narrowest continuous original wording that creates the issue: normally the relevant subclause, obligation, exclusion, consequence, definition limb, or payment or termination trigger — one to three complete sentences or the smallest complete contractual unit. Copy it exactly from the packet. Do not anchor a section heading, schedule heading, table title or clause label when operative wording appears below it.

For a missing protection, do not invent absent text. Anchor the nearest meaningful insertion point — the affected clause, related clause group, schedule entry or a relevant heading where the new clause belongs — set `missing_protection: true`, give a `placement_reason`, and make clear that the concern is an omission.

## Deliverable

- Use the three chosen categories consistently in findings, comments, the colour legend and the report.
- Unless the user asked for chat-only analysis, a review is complete only after `review_finalize_document` returns its deliverables with verified annotation coverage. The original upload is never altered; the review is a separate file. A DOCX target keeps its formatting in the annotated copy. A PDF target is reconstructed as an editable DOCX that aims to preserve its layout; report any `formatting_notice` the tool returns, and do not claim the original layout was preserved when only extracted text was available.
- In the final response, summarise the findings by category with clause references, state the evidence gaps and assumptions, and cite supporting authorities in the format required by the `de-saram-legal-final-answer` skill. Download links and previews are added automatically; do not expose local paths.
