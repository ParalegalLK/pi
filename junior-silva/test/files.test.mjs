import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { extensionForMime, inputFile, markdownLinks, stripServiceFileLinks } from "../core/files.mjs";
import { translatedOutputName } from "../services/translator.mjs";

// inputFile reads through the chat scope; the native mode lets it read these temporary files.
process.env.JS_NATIVE_DEV = "1";

test("inputFile accepts the types LibreChat lets users upload to Junior Silva 2, and refuses others", async (t) => {
	const directory = await mkdtemp(path.join(os.tmpdir(), "junior-silva-input-types-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const accepted = ["a.pdf", "a.doc", "a.docx", "a.odt", "a.rtf", "a.xls", "a.xlsx", "a.ods", "a.csv", "a.ppt", "a.pptx", "a.txt", "a.md", "a.json", "a.png", "a.jpg", "a.JPEG"];
	const refused = ["a.html", "a.zip", "a.exe", "a"];
	for (const name of [...accepted, ...refused]) await writeFile(path.join(directory, name), "x");
	for (const name of accepted) assert.equal((await inputFile(path.join(directory, name))).name, name);
	for (const name of refused) await assert.rejects(inputFile(path.join(directory, name)), /has an unsupported file type/);
});

test("an upload without a name gets the extension of its type", () => {
	assert.equal(extensionForMime("application/vnd.ms-excel"), ".xls");
	assert.equal(extensionForMime("application/vnd.oasis.opendocument.spreadsheet"), ".ods");
	assert.equal(extensionForMime("application/rtf"), ".rtf");
	assert.equal(extensionForMime("application/vnd.ms-powerpoint"), ".ppt");
	assert.equal(extensionForMime("text/csv; charset=utf-8"), ".csv");
	assert.equal(extensionForMime("Application/PDF"), ".pdf");
	assert.equal(extensionForMime("image/jpeg"), ".jpg");
	assert.equal(extensionForMime("application/x-msdownload"), ".bin");
	assert.equal(extensionForMime(), ".bin");
});

test("markdownLinks does not absorb text from preceding lines", () => {
	const response = `Translation complete.\n\n[Download as PDF](https://example.test/download?file=/app/shared/translated.pdf)\n[Download as DOCX](https://example.test/download?file=/app/shared/translated.docx)`;
	assert.deepEqual(markdownLinks(response), [
		{ label: "Download as PDF", url: "https://example.test/download?file=/app/shared/translated.pdf" },
		{ label: "Download as DOCX", url: "https://example.test/download?file=/app/shared/translated.docx" },
	]);
});

test("translatedOutputName preserves the extension from the translator file query", () => {
	assert.equal(translatedOutputName({ label: "Download as DOCX", url: "https://example.test/download?file=/app/shared/my%20translation.docx" }), "my translation.docx");
	assert.equal(translatedOutputName({ label: "View as Text", url: "https://example.test/download?file=/app/shared/my-translation.md" }), "my-translation.md");
});

test("translatedOutputName falls back to a typed stable name", () => {
	assert.equal(translatedOutputName({ label: "Download as PDF", url: "https://example.test/download" }, 2), "translated-document-3.pdf");
});

test("stripServiceFileLinks removes translator download URLs", () => {
	const response = "Done. [Download as DOCX](https://example.test/download?file=/app/shared/translated.docx)";
	assert.equal(stripServiceFileLinks(response), "Done. Download as DOCX");
});
