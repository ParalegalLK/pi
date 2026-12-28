import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const renderer = fileURLToPath(new URL("../review/render_review_docx.py", import.meta.url));

/** Render a source-anchored review DOCX. Resolves with the renderer's JSON stdout. */
export function renderReviewDocx({ sourceFile, sourceTextFile, findingsFile, outputFile, title, perspective }) {
	const args = [renderer, "--findings", findingsFile, "--output", outputFile, "--title", title, "--perspective", perspective];
	if (sourceFile) args.push("--source", sourceFile);
	if (sourceTextFile) args.push("--source-text", sourceTextFile);
	return new Promise((resolve, reject) => {
		execFile("python3", args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 600_000 }, (error, stdout, stderr) => {
			if (error) return reject(new Error(`Review DOCX renderer failed: ${String(stderr || stdout || error.message).trim().slice(-1200)}`));
			resolve({ stdout: String(stdout), stderr: String(stderr) });
		});
	});
}
