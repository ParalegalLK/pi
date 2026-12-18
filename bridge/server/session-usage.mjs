// Pi's model calls for one request, from the chat's session files: what its runs added there since the request
// began. Both agents' usage records come from it (usage-ledger.mjs).
import { constants } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { addModelUsage, createModelUsage } from "./usage.mjs";

// The size of each of the chat's session files now, so that requestModelUsage() reads only what comes after.
export async function sessionFileSizes(directory) {
	const sizes = new Map();
	try {
		const entries = await readdir(directory, { withFileTypes: true });
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
			const file = path.join(directory, entry.name);
			sizes.set(file, (await stat(file)).size);
		}
	} catch (caught) {
		if (caught?.code !== "ENOENT") throw caught;
	}
	return sizes;
}

// Pi's model calls for one whole request, per model: every assistant message its runs added to the chat's
// session files, a retry's and a repair run's too. A chat's messages run one at a time, so the added lines
// are this request's alone. Pi can write in this folder, so a link or a FIFO in it is never followed.
export async function requestModelUsage(directory, sizesBefore) {
	const modelUsage = createModelUsage();
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
		const file = path.join(directory, entry.name);
		const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
		if (!handle) continue;
		try {
			const offset = sizesBefore.get(file) || 0;
			const info = await handle.stat();
			if (!info.isFile() || info.size <= offset) continue;
			const added = Buffer.alloc(info.size - offset);
			const { bytesRead } = await handle.read(added, 0, added.length, offset);
			for (const line of added.subarray(0, bytesRead).toString("utf8").split(/\r?\n/)) {
				try {
					const event = JSON.parse(line);
					if (event.type === "message" && event.message?.role === "assistant") addModelUsage(modelUsage, event.message);
				} catch { }
			}
		} finally {
			await handle.close();
		}
	}
	return modelUsage;
}
