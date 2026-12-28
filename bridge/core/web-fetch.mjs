// The bridge's one way to read a public web page or online document for Pi (web_page_read). Pi's
// sandbox has no internet, but the bridge has, and it can also reach its own networks: the runner,
// the document parser and the cloud's metadata address. So every link is checked here before any
// connection: http(s) on the normal web ports only, and a public internet address only. That address
// is pinned for the connection, so the name can't switch to an internal address between the check and
// the connect (DNS rebinding). Every redirect is checked the same way, GET is the only method, and
// reading stops at a size limit.
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

const MAX_URL_LENGTH = 2000;
const MAX_REDIRECTS = 5;
const RETRY_DELAY_MS = 500;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// A normal browser's request: some sites refuse unknown clients or hide the page from them.
const REQUEST_HEADERS = Object.freeze({
	"user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
	accept: "text/html,application/xhtml+xml,application/pdf;q=0.9,text/plain;q=0.8,*/*;q=0.5",
	"accept-language": "en-GB,en;q=0.9,si;q=0.8,ta;q=0.7",
	"accept-encoding": "gzip, deflate, br",
});

// One list per address family: a BlockList also matches IPv4 against IPv4-mapped IPv6 rules and back,
// so one shared list with ::ffff:0:0/96 in it would refuse every IPv4 address.
const reservedIpv4 = new BlockList();
// IPv4: this network, private, shared (carrier NAT), loopback, link-local (the cloud's metadata address),
// IETF and test networks, the 6to4 relay, benchmarking, multicast and reserved (broadcast included).
for (const [network, prefix] of [
	["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
	["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
	["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) reservedIpv4.addSubnet(network, prefix, "ipv4");
const reservedIpv6 = new BlockList();
// IPv6: unspecified, loopback, IPv4-mapped and NAT64 (both carry an IPv4 address inside), discard,
// IETF protocol space (Teredo included), documentation, 6to4, unique local, link-local and multicast.
for (const [network, prefix] of [
	["::", 128], ["::1", 128], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64],
	["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
]) reservedIpv6.addSubnet(network, prefix, "ipv6");

/** An unsafe or unusable link. web_page_read refuses it as a tool error. */
export class LinkRefused extends Error {}

/** A problem on the site's side (no such site, refused, too slow, too large). web_page_read reports it as a result. */
export class PageProblem extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

/** True for a public internet address; false for loopback, private, link-local, shared, reserved and multicast addresses, and for anything that isn't an IP address. */
export function isPublicAddress(address) {
	const family = isIP(address);
	if (family === 4) return !reservedIpv4.check(address, "ipv4");
	return family === 6 && !reservedIpv6.check(address, "ipv6");
}

/** The link as a URL, without its #fragment: http(s) only, no user name or password, at most 2,000 characters. A bare "example.lk/page" gets https://. */
export function parseLink(value) {
	const text = String(value ?? "").trim();
	if (!text) throw new LinkRefused("Give url: the link of the web page or online document to read.");
	if (text.length > MAX_URL_LENGTH) throw new LinkRefused(`Links longer than ${MAX_URL_LENGTH} characters can't be opened.`);
	let url;
	try {
		url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
	} catch {
		throw new LinkRefused("That isn't a valid web link.");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new LinkRefused("Only http and https links can be opened.");
	if (url.username || url.password) throw new LinkRefused("Links with a user name or password can't be opened.");
	url.hash = "";
	return url;
}

// The live rules. Tests pass their own, to read from a local test server: an option, never a setting.
const PUBLIC_INTERNET = Object.freeze({
	resolve: (host) => lookup(host, { all: true }),
	addressAllowed: isPublicAddress,
	portAllowed: (url) => !url.port || url.port === "80" || url.port === "443",
});

/**
 * Read one public link: { finalUrl, redirects, status, type, contentType, body }. Every hop is checked and
 * pinned, at most 5 redirects are followed, and a timeout, a dropped connection or a 5xx is tried once
 * more. limitFor(mediaType) gives the most bytes to read for a successful reply of that type; 0 means
 * don't read it. Throws LinkRefused for an unsafe link and PageProblem for the site's problems.
 */
export async function fetchPublicPage(link, { timeoutMs = 20_000, limitFor = () => 5 * 1024 * 1024, policy = PUBLIC_INTERNET } = {}) {
	let url = link instanceof URL ? link : parseLink(link);
	for (let redirects = 0; ; redirects += 1) {
		if (!policy.portAllowed(url)) throw new LinkRefused(`Not allowed: only the normal web ports (80 and 443) can be opened, not ${url.port}.`);
		const pinned = await publicAddress(url, policy);
		const reply = await triedTwice(() => requestOnce(url, pinned, { timeoutMs, limitFor }));
		if (reply.location === undefined) return { finalUrl: url.href, redirects, ...reply };
		if (redirects >= MAX_REDIRECTS) throw new PageProblem("too_many_redirects", `The page redirected more than ${MAX_REDIRECTS} times.`);
		let next;
		try {
			next = new URL(reply.location, url);
		} catch {
			throw new PageProblem("site_error", "The site redirected to an invalid link.");
		}
		url = parseLink(next.href);
	}
}

// The address to connect to: every address the name resolves to must be public, so a name that mixes a
// public and an internal answer is refused too. IPv4 first: the bridge's container may have no IPv6 route.
async function publicAddress(url, policy) {
	const host = url.hostname.replace(/^\[|\]$/g, "");
	let addresses;
	if (isIP(host)) addresses = [{ address: host, family: isIP(host) }];
	else {
		try {
			addresses = await policy.resolve(host);
		} catch (error) {
			throw new PageProblem(error?.code === "ENOTFOUND" ? "not_found" : "site_error", `${host} couldn't be found (${error?.code ?? "no address"}).`);
		}
	}
	if (!addresses.length) throw new PageProblem("not_found", `${host} has no address.`);
	if (addresses.some(({ address }) => !policy.addressAllowed(address))) throw new LinkRefused(`Not allowed: ${host} points to an internal or reserved address, not the public internet.`);
	return addresses.find(({ family }) => family === 4) ?? addresses[0];
}

async function triedTwice(attempt) {
	try {
		const reply = await attempt();
		if (reply.status < 500) return reply;
	} catch (error) {
		if (!(error instanceof PageProblem) || !["timeout", "site_error"].includes(error.status)) throw error;
	}
	await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
	return attempt();
}

function mediaType(header) {
	return String(header ?? "").split(";")[0].trim().toLowerCase();
}

function decoded(response) {
	const encoding = String(response.headers["content-encoding"] ?? "").trim().toLowerCase();
	if (encoding === "gzip" || encoding === "x-gzip") return response.pipe(createGunzip());
	if (encoding === "deflate") return response.pipe(createInflate());
	if (encoding === "br") return response.pipe(createBrotliDecompress());
	return response;
}

function requestOnce(url, pinned, { timeoutMs, limitFor }) {
	return new Promise((resolve, reject) => {
		const secure = url.protocol === "https:";
		const host = url.hostname.replace(/^\[|\]$/g, "");
		const fail = (error) => reject(error instanceof PageProblem || error instanceof LinkRefused ? error
			: error?.name === "TimeoutError" || error?.name === "AbortError" ? new PageProblem("timeout", `The site didn't answer within ${Math.round(timeoutMs / 1000)} seconds.`)
			: new PageProblem("site_error", `The site couldn't be reached (${error?.code ?? error?.message ?? "connection failed"}).`));
		const request = (secure ? https : http).request({
			protocol: url.protocol,
			hostname: host,
			port: url.port || (secure ? 443 : 80),
			path: `${url.pathname}${url.search}`,
			method: "GET",
			headers: REQUEST_HEADERS,
			agent: false,
			servername: secure && !isIP(host) ? host : undefined,
			signal: AbortSignal.timeout(timeoutMs),
			// Connect to the address checked above, never to a new DNS answer.
			lookup: (_name, options, callback) => (options?.all ? callback(null, [pinned]) : callback(null, pinned.address, pinned.family)),
		}, (response) => {
			const status = response.statusCode ?? 0;
			const type = mediaType(response.headers["content-type"]);
			if (REDIRECT_STATUSES.has(status) && response.headers.location) {
				response.resume();
				return resolve({ status, location: String(response.headers.location) });
			}
			const limit = status >= 200 && status < 300 ? limitFor(type) : 0;
			const reply = { status, type, contentType: String(response.headers["content-type"] ?? "") };
			if (limit === 0) {
				response.destroy();
				return resolve({ ...reply, body: Buffer.alloc(0) });
			}
			const tooLarge = () => new PageProblem("too_large", `The page is larger than the ${Math.round(limit / 1024 / 1024)} MB limit.`);
			if (Number(response.headers["content-length"]) > limit && !response.headers["content-encoding"]) {
				response.destroy();
				return reject(tooLarge());
			}
			const stream = decoded(response);
			const chunks = [];
			let size = 0;
			// The limit counts decoded bytes, so a small compressed reply can't unpack into a huge one.
			stream.on("data", (chunk) => {
				size += chunk.length;
				if (size > limit) {
					response.destroy();
					stream.destroy();
					return reject(tooLarge());
				}
				chunks.push(chunk);
			});
			stream.on("end", () => resolve({ ...reply, body: Buffer.concat(chunks) }));
			stream.on("error", fail);
			response.on("error", fail);
		});
		request.on("error", fail);
		request.end();
	});
}
