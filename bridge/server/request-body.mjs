// A chat request's JSON body, read up to a size limit, for both agents' chat endpoints.
//
// LibreChat shows an error status in a red box, with the status in front of its text, and only a normal answer
// as chat text. So a body over the limit is still read to its end, up to twice the limit, keeping only its first
// and last 64 KB: they say whether the client asked for a stream, and then the "too big" text can go back as a
// normal answer (user-messages.mjs).
const EDGE_BYTES = 64 * 1024;
// "stream": true as a key of the body. Inside a JSON string its quotes are escaped, so a message's text can't match.
const ASKS_FOR_STREAM = /(?<!\\)"stream"\s*:\s*true/;

// The parsed body, or a 413 error whose streaming says whether the client asked for a stream.
export async function readJsonBody(req, maxBytes) {
	const chunks = [];
	let size = 0;
	let head;
	let tail = Buffer.alloc(0);
	for await (const chunk of req) {
		size += chunk.length;
		if (size <= maxBytes) {
			chunks.push(chunk);
			continue;
		}
		if (!head) {
			head = Buffer.concat([...chunks, chunk]).subarray(0, EDGE_BYTES);
			chunks.length = 0;
		}
		tail = Buffer.concat([tail, chunk]).subarray(-EDGE_BYTES);
		// Past twice the limit it isn't read any further, and the answer is the plain 413.
		if (size > 2 * maxBytes) break;
	}
	if (head) {
		const streaming = size <= 2 * maxBytes && [head, tail].some((edge) => ASKS_FOR_STREAM.test(edge.toString("latin1")));
		throw Object.assign(new Error("Request exceeds the configured upload limit"), { status: 413, streaming });
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}
