import { describe, expect, it } from 'vitest';
import pkg from '../package.json';
import { QUEUE_MAX_RETRIES } from '../src/link-status';
import vitestConfigText from '../vitest.config.mts?raw';
import wranglerText from '../wrangler.jsonc?raw';
import { parseJsonc } from './jsonc';

/** A queue consumer entry. */
type Consumer = { queue: string; dead_letter_queue?: string; max_retries?: number; max_concurrency?: number };

/** The parts of `wrangler.jsonc` these tests read. */
type WranglerConfig = {
	assets?: { run_worker_first?: unknown };
	d1_databases?: unknown[];
	queues?: { consumers?: Consumer[] };
	env?: Record<string, { queues?: { consumers?: Consumer[] } } | undefined>;
	observability?: {
		enabled?: boolean;
		logs?: { enabled?: boolean };
		traces?: { enabled?: boolean; head_sampling_rate?: number };
		issues?: { enabled?: boolean };
	};
};

describe('JSONC scanner', () => {
	it('keeps comment-like text inside strings and drops real comments and trailing commas', () => {
		const text = '{ "a": ["/api/*"], // c\n "b": "https://x.test/y", /* d */ "c": "q\\"//", }';
		expect(parseJsonc(text)).toEqual({ a: ['/api/*'], b: 'https://x.test/y', c: 'q"//' });
	});
});

describe('wrangler.jsonc', () => {
	const config = parseJsonc<WranglerConfig>(wranglerText);

	it('parses correctly (guard: run_worker_first and the D1 binding survive the comment strip)', () => {
		// #9 adds the MCP and OAuth paths; delivery-config.test.ts checks the full list.
		expect(config.assets?.run_worker_first).toEqual(expect.arrayContaining(['/api/*']));
		expect(config.d1_databases?.length).toBeGreaterThan(0);
	});

	it('sends messages of stash-links to the dead letter queue stash-links-dlq after 3 retries', () => {
		const consumer = config.queues?.consumers?.find((c) => c.queue === 'stash-links');
		expect(consumer).toBeDefined();
		expect(consumer?.dead_letter_queue).toBe('stash-links-dlq');
		expect(consumer?.max_retries).toBe(3);
	});

	it('has max_retries of the stash-links consumer equal to QUEUE_MAX_RETRIES (the last-delivery check in the code)', () => {
		const consumer = config.queues?.consumers?.find((c) => c.queue === 'stash-links');
		expect(QUEUE_MAX_RETRIES).toBe(3);
		expect(consumer?.max_retries).toBe(QUEUE_MAX_RETRIES);
	});

	it('runs every stash-links* consumer (top level, env.production, env.staging) with max_concurrency 1 (Browser Run pacing, #29)', () => {
		const blocks = [
			['top level', config.queues?.consumers],
			['env.production', config.env?.production?.queues?.consumers],
			['env.staging', config.env?.staging?.queues?.consumers],
		] as const;
		for (const [label, consumers] of blocks) {
			const links = (consumers ?? []).filter((c) => c.queue.startsWith('stash-links') && !c.queue.endsWith('-dlq'));
			expect(links.length, `${label} has no stash-links consumer`).toBeGreaterThan(0);
			for (const c of links) expect(c.max_concurrency, `${label} ${c.queue}`).toBe(1);
		}
	});

	it('turns on Workers Logs, sampled Traces and Issues', () => {
		const o = config.observability;
		expect(o?.logs?.enabled).toBe(true);
		expect(o?.traces?.enabled).toBe(true);
		const rate = o?.traces?.head_sampling_rate;
		expect(typeof rate).toBe('number');
		expect(rate).toBeGreaterThan(0);
		expect(rate).toBeLessThanOrEqual(1);
		expect(o?.issues?.enabled).toBe(true);
	});
});

/** Every R2 bucket name declared anywhere in `wrangler.jsonc` (top level, environments, previews). */
function bucketNames(value: unknown): string[] {
	if (Array.isArray(value)) return value.flatMap(bucketNames);
	if (!value || typeof value !== 'object') return [];
	const record = value as Record<string, unknown>;
	const own = typeof record.bucket_name === 'string' && typeof record.binding === 'string' ? [record.bucket_name] : [];
	return [...own, ...Object.values(record).flatMap(bucketNames)];
}

describe('wrangler.jsonc: R2 buckets', () => {
	const names = bucketNames(parseJsonc(wranglerText));

	it('declares stash-screenshots and stash-screenshots-staging', () => {
		expect(names).toContain('stash-screenshots');
		expect(names).toContain('stash-screenshots-staging');
	});

	it('uses valid bucket names only (lowercase letters, digits and hyphens, 3 to 63 characters)', () => {
		for (const name of names) expect(name, name).toMatch(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
	});
});

describe('package.json: npm run check', () => {
	it('type-checks test/ too (tsc -p test/tsconfig.json)', () => {
		expect(pkg.scripts.check).toContain('tsc -p test/tsconfig.json');
	});
});

describe('vitest.config.mts', () => {
	it('turns remote bindings off, so the tests never need a Cloudflare login (Workers AI stays a fake)', () => {
		expect(vitestConfigText).toMatch(/remoteBindings:\s*false/);
	});
});
