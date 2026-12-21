import { NonRetryableError } from 'cloudflare:workflows';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertPublicHost } from '../src/resolve-host';
import { type FakePage, fetchedUrls, mockFetch } from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

/** Waits for a promise that must reject and returns what it rejected with. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise;
	} catch (e) {
		return e as Error;
	}
	throw new Error('expected the promise to reject');
}

/** The DNS record types the check asks for. */
type RecordType = 'A' | 'AAAA';

/** The exact DoH JSON URL the check fetches for a (normalised) host and record type. */
function dohUrl(host: string, type: RecordType): string {
	return `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`;
}

/** One DNS answer: `type` 1 = A, 28 = AAAA, 5 = CNAME. */
type DnsAnswer = { name: string; type: number; TTL: number; data: string };

/** An A answer for `name`. */
const a = (name: string, data: string): DnsAnswer => ({ name, type: 1, TTL: 300, data });

/** An AAAA answer for `name`. */
const aaaa = (name: string, data: string): DnsAnswer => ({ name, type: 28, TTL: 300, data });

/** A CNAME answer for `name`. */
const cname = (name: string, data: string): DnsAnswer => ({ name, type: 5, TTL: 300, data });

/** A DoH JSON reply with `Status` and, if given, `Answer`. */
function dnsReply(status: number, answers?: DnsAnswer[]): FakePage {
	const body: Record<string, unknown> = { Status: status };
	if (answers) body.Answer = answers;
	return { headers: { 'content-type': 'application/dns-json' }, body: JSON.stringify(body) };
}

/** Fake DoH pages for both queries of one host. */
function dohPages(host: string, aReply: FakePage, aaaaReply: FakePage): Record<string, FakePage> {
	return { [dohUrl(host, 'A')]: aReply, [dohUrl(host, 'AAAA')]: aaaaReply };
}

/** The `accept` header of each fetch call (from the init, or from a Request input). */
function acceptHeaders(spy: ReturnType<typeof mockFetch>): (string | null)[] {
	return spy.mock.calls.map(([input, init]) => {
		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		return headers.get('accept');
	});
}

describe('assertPublicHost(): a name that resolves to a private address is blocked', () => {
	it('throws NonRetryableError blocked_address for 127.0.0.1.nip.io with an A answer 127.0.0.1', async () => {
		const host = '127.0.0.1.nip.io';
		mockFetch('pass', dohPages(host, dnsReply(0, [a(host, '127.0.0.1')]), dnsReply(0)));

		const error = await rejection(assertPublicHost(host));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message).toContain('blocked_address');
		expect(error.message).toContain(host);
	});

	it.each(['::1', 'fd00::1'])('throws NonRetryableError blocked_address for an AAAA answer %s', async (ip) => {
		const host = 'six.example.com';
		mockFetch('pass', dohPages(host, dnsReply(0, [a(host, '104.16.0.1')]), dnsReply(0, [aaaa(host, ip)])));

		const error = await rejection(assertPublicHost(host));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message).toContain('blocked_address');
	});

	it('throws blocked_address when one of several A answers is private', async () => {
		const host = 'mixed.example.com';
		mockFetch('pass', dohPages(host, dnsReply(0, [a(host, '104.16.0.1'), a(host, '10.0.0.1')]), dnsReply(0)));

		const error = await rejection(assertPublicHost(host));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message).toContain('blocked_address');
	});

	it('fails closed: an A answer whose data is not an IP address throws NonRetryableError blocked_address', async () => {
		const host = 'weird.example.com';
		mockFetch('pass', dohPages(host, dnsReply(0, [a(host, 'not-an-ip')]), dnsReply(0)));

		const error = await rejection(assertPublicHost(host));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message).toContain('blocked_address');
	});
});

describe('assertPublicHost(): public answers pass', () => {
	it('passes for public A (104.16.0.1) and AAAA (2606:4700::1) answers, with exactly the A then the AAAA query', async () => {
		const host = 'public.example.com';
		const fetchSpy = mockFetch('pass', dohPages(host, dnsReply(0, [a(host, '104.16.0.1')]), dnsReply(0, [aaaa(host, '2606:4700::1')])));

		await expect(assertPublicHost(host)).resolves.toBeUndefined();

		expect(fetchedUrls(fetchSpy).map((u) => new URL(u).href)).toEqual([
			new URL(dohUrl(host, 'A')).href,
			new URL(dohUrl(host, 'AAAA')).href,
		]);
	});

	it('skips a CNAME answer and passes for the public A answer after it', async () => {
		const host = 'www.example.com';
		mockFetch('pass', dohPages(host, dnsReply(0, [cname(host, 'cdn.example.net.'), a('cdn.example.net.', '104.16.0.1')]), dnsReply(0)));

		await expect(assertPublicHost(host)).resolves.toBeUndefined();
	});

	it('passes for a host with only an A answer (AAAA Status 0, no Answer)', async () => {
		const host = 'v4only.example.com';
		mockFetch('pass', dohPages(host, dnsReply(0, [a(host, '104.16.0.1')]), dnsReply(0)));

		await expect(assertPublicHost(host)).resolves.toBeUndefined();
	});

	it('passes for a host with only an AAAA answer (A Status 0, no Answer)', async () => {
		const host = 'v6only.example.com';
		mockFetch('pass', dohPages(host, dnsReply(0), dnsReply(0, [aaaa(host, '2606:4700::1')])));

		await expect(assertPublicHost(host)).resolves.toBeUndefined();
	});

	it('sends accept: application/dns-json on both requests', async () => {
		const host = 'header.example.com';
		const fetchSpy = mockFetch('pass', dohPages(host, dnsReply(0, [a(host, '104.16.0.1')]), dnsReply(0)));

		await assertPublicHost(host);

		expect(acceptHeaders(fetchSpy)).toEqual(['application/dns-json', 'application/dns-json']);
	});

	it('normalises the name first: Example.COM. queries name=example.com', async () => {
		const fetchSpy = mockFetch('pass', dohPages('example.com', dnsReply(0, [a('example.com', '104.16.0.1')]), dnsReply(0)));

		await expect(assertPublicHost('Example.COM.')).resolves.toBeUndefined();

		const urls = fetchedUrls(fetchSpy).map((u) => new URL(u));
		expect(urls).toHaveLength(2);
		for (const url of urls) {
			expect(url.origin + url.pathname).toBe('https://cloudflare-dns.com/dns-query');
			expect(url.searchParams.get('name')).toBe('example.com');
		}
		expect(urls.map((u) => u.searchParams.get('type'))).toEqual(['A', 'AAAA']);
	});
});

describe('assertPublicHost(): no address or DNS unavailable', () => {
	it('throws NonRetryableError dns_no_address when both queries are NXDOMAIN (Status 3)', async () => {
		const host = 'nothing.example.com';
		mockFetch('pass', dohPages(host, dnsReply(3), dnsReply(3)));

		const error = await rejection(assertPublicHost(host));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message).toContain('dns_no_address');
	});

	it('throws a plain (retryable) Error dns_unavailable for Status 2 (SERVFAIL)', async () => {
		const host = 'servfail.example.com';
		mockFetch('pass', dohPages(host, dnsReply(2), dnsReply(2)));

		const error = await rejection(assertPublicHost(host));

		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(NonRetryableError);
		expect(error.message).toContain('dns_unavailable');
	});

	it('throws a plain (retryable) Error dns_unavailable when DoH answers HTTP 503', async () => {
		const host = 'down.example.com';
		const down: FakePage = { status: 503, body: 'unavailable' };
		mockFetch('pass', dohPages(host, down, down));

		const error = await rejection(assertPublicHost(host));

		expect(error).not.toBeInstanceOf(NonRetryableError);
		expect(error.message).toContain('dns_unavailable');
	});

	it('throws a plain (retryable) Error dns_unavailable when the reply is not JSON', async () => {
		const host = 'html.example.com';
		const html: FakePage = { headers: { 'content-type': 'text/html' }, body: '<html>oops</html>' };
		mockFetch('pass', dohPages(host, html, html));

		const error = await rejection(assertPublicHost(host));

		expect(error).not.toBeInstanceOf(NonRetryableError);
		expect(error.message).toContain('dns_unavailable');
	});

	it('throws a plain (retryable) Error dns_unavailable when the DoH fetch fails (network error)', async () => {
		// No DoH page is mocked, so the fetch spy rejects like a lost connection.
		mockFetch('pass');

		const error = await rejection(assertPublicHost('unreachable.example.com'));

		expect(error).not.toBeInstanceOf(NonRetryableError);
		expect(error.message).toContain('dns_unavailable');
	});
});

describe('assertPublicHost(): IP literals and localhost are decided without DNS', () => {
	it('passes a public IPv4 literal without any fetch', async () => {
		const fetchSpy = mockFetch();

		await expect(assertPublicHost('104.16.0.1')).resolves.toBeUndefined();

		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it.each(['127.0.0.1', '10.0.0.1', '[::1]', 'localhost', 'a.localhost', 'LOCALHOST.'])(
		'throws NonRetryableError blocked_address for %s without any fetch',
		async (host) => {
			const fetchSpy = mockFetch();

			const error = await rejection(assertPublicHost(host));

			expect(error).toBeInstanceOf(NonRetryableError);
			expect(error.message).toContain('blocked_address');
			expect(fetchSpy).not.toHaveBeenCalled();
		},
	);
});
