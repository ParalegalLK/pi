import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import PptxGenJS from "pptxgenjs";
import { parsePdf } from "../core/document-text.mjs";
import { preparePreview } from "../core/previews.mjs";
import { insideBiggerBlock, simplePdf } from "./fixtures/simple-pdf.mjs";

test("PPTX preview uses the trusted slide gallery rather than a model-authored HTML summary", async (t) => {
	const directory = await mkdtemp(path.join(os.tmpdir(), "junior-silva-preview-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const filename = path.join(directory, "due-diligence.pptx");
	const deck = new PptxGenJS();
	for (const title of ["Sri Lankan legal due diligence", "Key legal risks"]) {
		const slide = deck.addSlide();
		slide.addText(title, { x: 0.6, y: 0.5, w: 9, h: 0.5 });
		slide.addText("Verify authority, current status, and source documents.", { x: 0.6, y: 1.3, w: 9, h: 0.4 });
	}
	await deck.writeFile({ fileName: filename });
	const preview = await preparePreview(filename);
	assert.equal(preview.kind, "pptx");
	assert.match(preview.markup, /slide-gallery/);
	assert.match(preview.markup, /Sri Lankan legal due diligence/);
	assert.doesNotMatch(preview.markup, /Download the native PowerPoint for the full design/);
});

// Old PDF.js read these from the wrong place and failed with "bad XRef entry" on good PDFs.
test("a PDF reads right however Node hands over its bytes", async () => {
	const pdf = simplePdf("Plaint note");
	const ways = { "a small buffer, which Node takes from a shared pool": pdf, "a view inside a bigger block": insideBiggerBlock(pdf), "the start of a bigger block": insideBiggerBlock(pdf, { before: 0 }) };
	for (const [way, bytes] of Object.entries(ways)) assert.match((await parsePdf(bytes)).text, /Plaint note/, way);
});

test("PDF previews keep working one after another", async (t) => {
	const directory = await mkdtemp(path.join(os.tmpdir(), "junior-silva-preview-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const notes = ["Plaint note", "Answer note", "Replication note"];
	const files = notes.map((_, index) => path.join(directory, `note-${index}.pdf`));
	await Promise.all(files.map((file, index) => writeFile(file, simplePdf(notes[index]))));
	for (let round = 0; round < 3; round++) {
		for (const [index, file] of files.entries()) {
			const preview = await preparePreview(file);
			assert.equal(preview.kind, "pdf", `round ${round}, ${notes[index]}`);
			assert.match(preview.markup, new RegExp(notes[index]));
		}
	}
});
