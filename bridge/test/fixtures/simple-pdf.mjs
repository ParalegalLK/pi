// Test only: a small, real one-page PDF with the given text in one content stream. Its xref table
// gives each object's exact byte offset, as a real PDF's does, so PDF.js reads it like any other.
export function simplePdf(text) {
	const escaped = String(text).replace(/[\\()]/g, (character) => `\\${character}`);
	const content = `BT /F1 18 Tf 72 720 Td (${escaped}) Tj ET`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
		`<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
	];
	let pdf = "%PDF-1.4\n";
	const offsets = objects.map((body, index) => {
		const offset = Buffer.byteLength(pdf, "latin1");
		pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
		return offset;
	});
	const xref = Buffer.byteLength(pdf, "latin1");
	const entries = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
	pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries}`;
	pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(pdf, "latin1");
}

// The same bytes, as a view into a bigger memory block: the way Node often hands over a file.
export function insideBiggerBlock(bytes, { before = 1000, after = 1000 } = {}) {
	const block = Buffer.alloc(before + bytes.length + after, "x");
	bytes.copy(block, before);
	return block.subarray(before, before + bytes.length);
}
