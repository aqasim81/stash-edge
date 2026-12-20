import { describe, expect, it } from 'vitest';
import { QUEUE_MAX_RETRIES } from '../src/link-status';
import wranglerText from '../wrangler.jsonc?raw';
import { parseJsonc } from './jsonc';

/** The parts of `wrangler.jsonc` these tests read. */
type WranglerConfig = {
	assets?: { run_worker_first?: unknown };
	d1_databases?: unknown[];
	queues?: { consumers?: { queue: string; dead_letter_queue?: string; max_retries?: number }[] };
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
		expect(config.assets?.run_worker_first).toEqual(['/api/*']);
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
