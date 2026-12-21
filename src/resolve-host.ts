import { NonRetryableError } from 'cloudflare:workflows';
import { isBlockedHost, isIpLiteral } from './fetch-page';

/** The DNS over HTTPS JSON endpoint used to resolve host names. */
const DOH_URL = 'https://cloudflare-dns.com/dns-query';

/** DNS record type numbers in a DoH JSON answer. */
const RECORD_TYPES = { A: 1, AAAA: 28 } as const;

/** One DoH JSON reply, as far as it is read here. */
type DnsReply = { Status?: unknown; Answer?: unknown };

/** One DoH JSON answer, as far as it is read here. */
type DnsAnswer = { type?: unknown; data?: unknown };

/** Lowercases a host name and removes one trailing dot. */
function normaliseHost(hostname: string): string {
	return hostname.toLowerCase().replace(/\.$/, '');
}

/** Fetches one DoH JSON reply; HTTP errors, network errors and a body that is not JSON throw `dns_unavailable`. */
async function queryDns(host: string, type: keyof typeof RECORD_TYPES): Promise<DnsReply> {
	const url = `${DOH_URL}?name=${encodeURIComponent(host)}&type=${type}`;
	let res: Response;
	try {
		res = await fetch(url, { headers: { accept: 'application/dns-json' } });
	} catch (e) {
		throw new Error(`dns_unavailable: ${host} ${(e as Error).message}`, { cause: e });
	}
	if (res.status !== 200) {
		await res.body?.cancel();
		throw new Error(`dns_unavailable: ${host} HTTP ${res.status}`);
	}
	try {
		return await res.json<DnsReply>();
	} catch {
		throw new Error(`dns_unavailable: ${host} not JSON`);
	}
}

/**
 * The addresses of one reply's answers of the asked type, as URL hostnames (IPv6 in brackets). NXDOMAIN or no
 * answer gives none; another non-zero Status throws `dns_unavailable`; an address that does not parse fails closed.
 */
function addressesOf(host: string, reply: DnsReply, type: keyof typeof RECORD_TYPES): string[] {
	if (reply.Status === 3) return [];
	if (reply.Status !== 0) throw new Error(`dns_unavailable: ${host} Status ${String(reply.Status)}`);
	const answers = Array.isArray(reply.Answer) ? (reply.Answer as DnsAnswer[]) : [];
	return answers
		.filter((answer) => answer.type === RECORD_TYPES[type])
		.map((answer) => {
			const data = typeof answer.data === 'string' ? answer.data : '';
			const address = type === 'AAAA' ? `[${data}]` : data;
			if (!isIpLiteral(address)) throw new NonRetryableError(`blocked_address: ${host} bad answer`);
			return address;
		});
}

/**
 * Throws a NonRetryableError `blocked_address` unless the host is public. IP literals and `localhost` are decided by
 * `isBlockedHost` alone; any other name is resolved with DoH (A, then AAAA) and every address is checked. No address
 * at all throws NonRetryableError `dns_no_address`; DoH trouble throws a plain Error `dns_unavailable` (retried).
 *
 * Limit: time of check only. The address can change before the browser looks the name up itself (DNS rebinding).
 */
export async function assertPublicHost(hostname: string): Promise<void> {
	const host = normaliseHost(hostname);
	if (isBlockedHost(host)) throw new NonRetryableError(`blocked_address: ${host}`);
	if (isIpLiteral(host)) return;

	const aReply = await queryDns(host, 'A');
	const aaaaReply = await queryDns(host, 'AAAA');
	const addresses = [...addressesOf(host, aReply, 'A'), ...addressesOf(host, aaaaReply, 'AAAA')];
	const blocked = addresses.find(isBlockedHost);
	if (blocked) throw new NonRetryableError(`blocked_address: ${host} resolves to ${blocked}`);
	if (addresses.length === 0) throw new NonRetryableError(`dns_no_address: ${host}`);
}
