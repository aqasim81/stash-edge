import { NonRetryableError } from 'cloudflare:workflows';

/** The most bytes of a page that are read; the rest is cancelled (the `<title>` is near the top). */
export const MAX_PAGE_BYTES = 512 * 1024;

/** How many redirects `fetchPage` follows before it gives up. */
const MAX_REDIRECTS = 5;

/** The user agent sent with every page fetch. */
const USER_AGENT = 'StashBot/1.0';

/** Statuses that carry a `Location` to follow. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * True for an IPv4 address (as numbers) in a private, loopback, link-local, shared, benchmark, documentation,
 * multicast or reserved range.
 */
function isBlockedIpv4([a, b, c]: number[]): boolean {
	return (
		a === 0 || // 0.0.0.0/8
		a === 10 || // 10/8
		a === 127 || // 127/8
		a >= 224 || // 224/4 multicast, 240/4 reserved, 255.255.255.255
		(a === 100 && (b & 0xc0) === 64) || // 100.64/10
		(a === 169 && b === 254) || // 169.254/16
		(a === 172 && (b & 0xf0) === 16) || // 172.16/12
		(a === 192 && b === 168) || // 192.168/16
		(a === 192 && b === 0 && (c === 0 || c === 2)) || // 192.0.0/24 special, 192.0.2/24 documentation
		(a === 198 && (b & 0xfe) === 18) || // 198.18/15
		(a === 198 && b === 51 && c === 100) || // 198.51.100/24 documentation
		(a === 203 && b === 0 && c === 113) // 203.0.113/24 documentation
	);
}

/** Parses a dotted IPv4 address into four numbers, or null. */
function parseIpv4(host: string): number[] | null {
	if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null;
	const parts = host.split('.').map(Number);
	return parts.every((n) => n <= 255) ? parts : null;
}

/** Parses an IPv6 address (no brackets) into eight 16-bit groups, or null. An IPv4 tail (`::ffff:1.2.3.4`) is accepted. */
function parseIpv6(host: string): number[] | null {
	let text = host;
	const tailStart = host.lastIndexOf(':') + 1;
	const v4 = parseIpv4(host.slice(tailStart));
	if (v4) text = `${host.slice(0, tailStart)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;

	const halves = text.split('::');
	if (halves.length > 2) return null;
	const head = halves[0] ? halves[0].split(':') : [];
	const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
	const missing = 8 - head.length - tail.length;
	if (halves.length === 1 ? missing !== 0 : missing < 1) return null;

	const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
	if (!groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return null;
	return groups.map((g) => parseInt(g, 16));
}

/** The IPv4 address in the last 32 bits of eight IPv6 groups. */
function lastIpv4(groups: number[]): number[] {
	return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff];
}

/**
 * True for an IPv6 address that must not be fetched. Deny by default: only global unicast `2000::/3` passes, minus
 * 6to4 `2002::/16`, Teredo `2001::/32` and documentation `2001:db8::/32` and `3fff::/20`. IPv4-mapped `::ffff:a.b.c.d` and NAT64
 * `64:ff9b::/96` are decided by their IPv4 address.
 */
function isBlockedIpv6(groups: number[]): boolean {
	const [g0, g1] = groups;
	const zeroFrom = (from: number, to: number): boolean => groups.slice(from, to).every((g) => g === 0);
	if (zeroFrom(0, 5) && groups[5] === 0xffff) return isBlockedIpv4(lastIpv4(groups)); // ::ffff:a.b.c.d
	if (g0 === 0x64 && g1 === 0xff9b && zeroFrom(2, 6)) return isBlockedIpv4(lastIpv4(groups)); // 64:ff9b::/96
	if ((g0 & 0xe000) !== 0x2000) return true; // outside 2000::/3: ::, ::1, fc00::/7, fe80::/10, ff00::/8 and the rest
	return g0 === 0x2002 || (g0 === 0x2001 && (g1 === 0 || g1 === 0xdb8)) || (g0 & 0xfff0) === 0x3ff0; // 3fff::/20 documentation
}

/** True if a URL hostname is an IP literal: dotted IPv4, or IPv6 in brackets. */
export function isIpLiteral(hostname: string): boolean {
	if (hostname.startsWith('[') && hostname.endsWith(']')) return parseIpv6(hostname.slice(1, -1)) !== null;
	return parseIpv4(hostname) !== null;
}

/**
 * True if a URL hostname (`url.hostname`, IPv6 in brackets) must not be fetched: `localhost`, `*.localhost`
 * or an IP literal in a private, loopback, link-local, documentation or reserved range (IPv6: anything but global
 * unicast).
 *
 * Limit: names are not resolved here, so a name that resolves to a private address (`127.0.0.1.nip.io`) passes this
 * check. Before each Browser Run call the Workflow resolves the URL's host and its final host with DoH
 * (`assertPublicHost` in `resolve-host.ts`), which runs this check on every address. Deployed Workers refuse a
 * `fetch` to such a name themselves (error 1016); `wrangler dev` does not.
 */
export function isBlockedHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/\.$/, '');
	if (host === 'localhost' || host.endsWith('.localhost')) return true;
	if (host.startsWith('[') && host.endsWith(']')) {
		const groups = parseIpv6(host.slice(1, -1));
		return groups ? isBlockedIpv6(groups) : true;
	}
	const v4 = parseIpv4(host);
	return v4 ? isBlockedIpv4(v4) : false;
}

/** Throws a NonRetryableError unless the URL is http(s) on a host that may be fetched (page fetches and Browser Run). */
export function assertFetchable(url: URL): void {
	if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new NonRetryableError(`blocked_protocol: ${url.protocol}`);
	if (isBlockedHost(url.hostname)) throw new NonRetryableError(`blocked_address: ${url.hostname}`);
}

/** Resolves a Location header against the current URL; a malformed one throws NonRetryableError `bad_redirect`. */
function resolveRedirect(location: string, current: URL): URL {
	try {
		return new URL(location, current);
	} catch {
		throw new NonRetryableError('bad_redirect');
	}
}

/** Reads a body as text, at most MAX_PAGE_BYTES; past the cap the last chunk is cut and the stream cancelled. */
async function readCapped(body: ReadableStream<Uint8Array> | null): Promise<string> {
	if (!body) return '';
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let total = 0;
	let text = '';
	while (total < MAX_PAGE_BYTES) {
		const { done, value } = await reader.read();
		if (done) return text + decoder.decode();
		const chunk = value.subarray(0, MAX_PAGE_BYTES - total);
		total += chunk.byteLength;
		text += decoder.decode(chunk, { stream: true });
	}
	await reader.cancel();
	return text + decoder.decode();
}

/**
 * Fetches a page and returns its text (at most MAX_PAGE_BYTES) and the URL of the last hop. Redirects are followed
 * here, at most 5, and every hop is checked first, so no private IP literal is reached. A blocked target, too many
 * redirects or a 4xx throws a NonRetryableError; a 5xx throws a normal Error so the step retries.
 *
 * Limit: the hops are checked by name only (see `isBlockedHost`); the Workflow resolves the final URL's host with
 * DoH afterwards (`check final address`). Today the deployed runtime refuses names that resolve to private
 * addresses, locally nothing does. If the Worker ever gets private network reach, resolve and check every address
 * before each hop, and never send page fetches through a `vpc_networks` or `vpc_services` binding.
 *
 * `checkHost`, when given, is awaited with each hop's hostname after that check and before the hop's fetch; the eval
 * passes `assertPublicHost`, so a name resolving to a private address throws before it is fetched. Time of check
 * only: `fetch` looks the name up again (DNS rebinding). The Workflow passes nothing.
 */
export async function fetchPage(url: string, checkHost?: (hostname: string) => Promise<void>): Promise<{ html: string; finalUrl: string }> {
	let current = new URL(url);
	for (let redirects = 0; ; redirects++) {
		assertFetchable(current);
		await checkHost?.(current.hostname);
		const res = await fetch(current.href, { redirect: 'manual', headers: { 'user-agent': USER_AGENT } });
		const location = REDIRECT_STATUSES.has(res.status) ? res.headers.get('location') : null;
		if (location) {
			await res.body?.cancel();
			if (redirects === MAX_REDIRECTS) throw new NonRetryableError('too_many_redirects');
			current = resolveRedirect(location, current);
			continue;
		}
		if (!res.ok) {
			await res.body?.cancel();
			if (res.status < 500) throw new NonRetryableError(`HTTP ${res.status}`);
			throw new Error(`HTTP ${res.status}`);
		}
		return { html: await readCapped(res.body), finalUrl: current.href };
	}
}

/** The most characters of a page title that are kept. */
export const MAX_TITLE_CHARS = 200;

/** Returns the page's `<title>` text, trimmed and at most MAX_TITLE_CHARS long, or null if there is none. */
export function extractTitle(html: string): string | null {
	return cleanTitle(html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]);
}

/** Trims a title and cuts it to MAX_TITLE_CHARS; an empty or missing one gives null. */
export function cleanTitle(title: string | null | undefined): string | null {
	return title?.trim().slice(0, MAX_TITLE_CHARS) || null;
}
