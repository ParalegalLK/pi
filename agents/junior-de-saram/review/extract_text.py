#!/usr/bin/env python3
"""Print the readable text of a DOCX or PDF supplied on stdin.

Usage: extract_text.py docx|pdf < document

The bytes arrive on stdin, so this script never opens a path that Pi could swap.
DOCX text follows document body order (paragraphs and table cells, as the review
annotator walks them); PDF text follows PyMuPDF's page order.
"""
import io
import sys


def docx_text(data):
    import docx
    from docx.oxml.ns import qn
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    document = docx.Document(io.BytesIO(data))
    blocks = []
    seen_cells = set()

    def walk(parent, element):
        for child in element.iterchildren():
            if child.tag == qn("w:p"):
                text = Paragraph(child, parent).text
                if text.strip():
                    blocks.append(text)
            elif child.tag == qn("w:tbl"):
                table = Table(child, parent)
                for row in table.rows:
                    for cell in row.cells:
                        # Merged cells repeat across the grid; read each once.
                        if id(cell._tc) in seen_cells:
                            continue
                        seen_cells.add(id(cell._tc))
                        walk(cell, cell._tc)

    walk(document, document.element.body)
    return "\n\n".join(blocks)


def pdf_text(data):
    import fitz

    with fitz.open(stream=data, filetype="pdf") as document:
        return "\n".join(page.get_text("text") for page in document)


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in ("docx", "pdf"):
        raise SystemExit("usage: extract_text.py docx|pdf < document")
    data = sys.stdin.buffer.read()
    text = docx_text(data) if sys.argv[1] == "docx" else pdf_text(data)
    sys.stdout.write(text)


if __name__ == "__main__":
    main()
