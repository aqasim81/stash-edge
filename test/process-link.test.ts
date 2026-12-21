import { introspectWorkflowInstance } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BROWSER_PACE, BROWSER_SLOT_SECONDS } from '../src/process-link';
import {
	allLoggedLines,
	expectOnlySiteverify,
	fakeVector,
	getLink,
	insertLink,
	isLinkStatus,
	loggedLines,
	mockSiteverify,
	openLive,
	spyOnConsole,
	uniqueId,
} from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

/** The Workflow's step names, as in the plan's step table. */
const STEP = {
	markProcessing: 'mark processing',
	waitForSlot: 'wait for browser slot',
	checkAddress: 'check address',
	readPage: 'read page',
	fetchFallback: 'fetch page (fallback)',
	convertFallback: 'convert page (fallback)',
	checkFinalAddress: 'check final address',
	paceBrowserRun: 'pace browser run',
	screenshot: 'screenshot',
	summarise: 'summarise',
	summariseFallback: 'summarise (fallback)',
	embed: 'embed',
	index: 'index',
	markDone: 'mark done',
	markFailed: 'mark failed',
	removeObjects: 'remove objects',
	removeVector: 'remove vector',
	// #8: the live updates to the owner's StashAgent, and the title-only embedding after a Guardrails block.
	notifyProcessing: 'notify processing',
	notifyDone: 'notify done',
	notifyFailed: 'notify failed',
	embedTitleOnly: 'embed (title only)',
	// #10: the one Analytics Engine data point of a link that ends.
	recordMetrics: 'record metrics',
} as const;

/** A mocked step: its result, or the error it throws on every attempt. */
type StepMock = { result: unknown } | { error: Error };

/** Mocks for the outside-service steps (DoH, Browser Run, the site, Workers AI); a missing entry gets a default success. */
type StepMocks = {
	checkAddress?: StepMock;
	readPage?: StepMock;
	fetchFallback?: StepMock;
	convertFallback?: StepMock;
	checkFinalAddress?: StepMock;
	screenshot?: StepMock;
	summarise?: StepMock;
	summariseFallback?: StepMock;
	embed?: StepMock;
	index?: StepMock;
	removeVector?: StepMock;
	embedTitleOnly?: StepMock;
	notifyProcessing?: StepMock;
	notifyDone?: StepMock;
	notifyFailed?: StepMock;
	/** `real`: the notify steps are not mocked and reach the owner's real local StashAgent (#8). Default `mock`. */
	notify?: 'mock' | 'real';
};

/** What a mocked notify step returns by default (#8). */
const NOTIFIED = { notified: true };

/** The vector the `embed (title only)` step returns by default (#8): another value than `embed`'s. */
const TITLE_EMBEDDING = { vector: fakeVector(0.02) };

/** A Guardrails block of the prompt (2016) and of the response (2017), as AI Gateway reports them (#8). */
const BLOCKED_2016 = 'AiGatewayError: 2016: Prompt blocked due to security configurations';
const BLOCKED_2017 = 'AiGatewayError: 2017: Response blocked due to security configurations';

/** The summary the summary steps return by default (an object, never a bare null: Miniflare needs a truthy mock). */
const DEFAULT_SUMMARY = { summary: 'A summary.' };

/** The embedding the `embed` step returns by default (#6): 768 numbers, wrapped in an object (a truthy mock). */
const DEFAULT_EMBEDDING = { vector: fakeVector() };

/** The modifier passed to `instance.modify()`. */
type Modifier = Parameters<Parameters<Awaited<ReturnType<typeof introspectWorkflowInstance>>['modify']>[0]>[0];

/** A sleep step, by name. */
type SleepStep = { name: string };

/** The two pacing sleeps; `runLink` disables both by name unless a test says otherwise. Never all sleeps. */
const PACING_SLEEPS: SleepStep[] = [{ name: STEP.paceBrowserRun }, { name: STEP.waitForSlot }];

/** The title a fallback mock returns; a link must never end with it when the fallback is not meant to run. */
const FALLBACK_TITLE = 'Fallback title';

/**
 * Mocks every step that calls an outside service (DoH, Browser Run, the site, Workers AI), so no test reaches
 * cloudflare-dns.com, starts the local Chrome or reaches Workers AI. Retry delays are off.
 */
async function mockOutsideSteps(m: Modifier, id: string, url: string, mocks: StepMocks = {}): Promise<void> {
	await m.disableRetryDelays();
	// The DNS steps return the host they checked; Miniflare uses a mocked result only when it is truthy.
	const all: [string, StepMock][] = [
		[STEP.checkAddress, mocks.checkAddress ?? { result: new URL(url).hostname }],
		[STEP.readPage, mocks.readPage ?? { result: { title: 'T', text: 'page text', finalUrl: url } }],
		[STEP.fetchFallback, mocks.fetchFallback ?? { result: { key: `pages/${id}.html`, finalUrl: url } }],
		[STEP.convertFallback, mocks.convertFallback ?? { result: { title: FALLBACK_TITLE, text: 'fallback text' } }],
		[STEP.checkFinalAddress, mocks.checkFinalAddress ?? { result: 'final.example' }],
		[STEP.screenshot, mocks.screenshot ?? { result: `screenshots/${id}.jpg` }],
		[STEP.summarise, mocks.summarise ?? { result: DEFAULT_SUMMARY }],
		[STEP.summariseFallback, mocks.summariseFallback ?? { result: DEFAULT_SUMMARY }],
		// The search index steps (#6): never reach Workers AI or Vectorize.
		[STEP.embed, mocks.embed ?? { result: DEFAULT_EMBEDDING }],
		[STEP.index, mocks.index ?? { result: { indexed: id } }],
		// The vector removal on the failure path (#35): never reaches Vectorize.
		[STEP.removeVector, mocks.removeVector ?? { result: { removed: id } }],
		// The title-only embedding after a Guardrails block (#8): never reaches Workers AI.
		[STEP.embedTitleOnly, mocks.embedTitleOnly ?? { result: TITLE_EMBEDDING }],
	];
	// The live updates (#8): mocked, unless a case needs the real broadcast.
	if (mocks.notify !== 'real') {
		all.push(
			[STEP.notifyProcessing, mocks.notifyProcessing ?? { result: NOTIFIED }],
			[STEP.notifyDone, mocks.notifyDone ?? { result: NOTIFIED }],
			[STEP.notifyFailed, mocks.notifyFailed ?? { result: NOTIFIED }],
		);
	}
	for (const [name, mock] of all) {
		if ('error' in mock) await m.mockStepError({ name }, mock.error);
		else await m.mockStepResult({ name }, mock.result);
	}
}

/** A Workflow instance as far as these helpers read it. */
type StepWaiter = { waitForStepResult(step: { name: string }): Promise<unknown> };

/** Waits for a step's result, failing (instead of hanging) if the step never ran under that name. */
async function stepResult(instance: StepWaiter, name: string, ms = 3000): Promise<unknown> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`step "${name}" did not run`)), ms);
	});
	try {
		return await Promise.race([instance.waitForStepResult({ name }), timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/** Asserts that a step of a completed instance never gave a result (it never ran, or never succeeded). */
async function expectNoResult(instance: StepWaiter, name: string): Promise<void> {
	await expect(stepResult(instance, name, 500), `step "${name}" gave a result`).rejects.toThrow('did not run');
}

/** Options of a run: the batch slot in the params, and which sleeps are disabled (by name). */
type RunOptions = { slot?: number; sleeps?: SleepStep[] };

/** Inserts a queued link, starts its Workflow with the given step mocks and waits until it completes. */
async function runLink(id: string, url: string, mocks: StepMocks = {}, extra?: (m: Modifier) => Promise<void>, options: RunOptions = {}) {
	await insertLink(id, url);
	const instance = await introspectWorkflowInstance(env.PROCESS_LINK, id);
	try {
		await instance.modify(async (m) => {
			await m.disableSleeps(options.sleeps ?? PACING_SLEEPS);
			await mockOutsideSteps(m, id, url, mocks);
			if (extra) await extra(m);
		});
		const params = options.slot === undefined ? { linkId: id, url } : { linkId: id, url, slot: options.slot };
		await env.PROCESS_LINK.create({ id, params });
		// run() catches every error and runs 'mark failed', so the instance ends complete, not errored.
		await instance.waitForStatus('complete');
		return instance;
	} catch (e) {
		await instance[Symbol.asyncDispose]();
		throw e;
	}
}

/** The three R2 keys a link can own. */
function linkKeys(id: string): string[] {
	return [`screenshots/${id}.jpg`, `pages/${id}.md`, `pages/${id}.html`];
}

describe('ProcessLink Workflow: success', () => {
	it('marks the link done with the page title and screenshot_key = screenshots/<id>.jpg', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-done-1';

		await using _instance = await runLink(id, 'https://example.com/workflow-done');

		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.title).toBe('T');
		expect(link?.screenshot_key).toBe(`screenshots/${id}.jpg`);
		expect(link?.error).toBeNull();
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('runs the steps of the plan, by name: mark processing, notify processing, check address, read page, screenshot, summarise, embed, index, mark done, notify done', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-step-names-1';
		const url = 'https://example.com/workflow-step-names';

		await using instance = await runLink(id, url);

		await stepResult(instance, STEP.markProcessing);
		await stepResult(instance, STEP.checkAddress);
		expect(await stepResult(instance, STEP.readPage)).toEqual({ title: 'T', text: 'page text', finalUrl: url });
		expect(await stepResult(instance, STEP.screenshot)).toBe(`screenshots/${id}.jpg`);
		expect(await stepResult(instance, STEP.summarise)).toEqual(DEFAULT_SUMMARY);
		expect(await stepResult(instance, STEP.embed)).toEqual(DEFAULT_EMBEDDING);
		expect(await stepResult(instance, STEP.index)).toEqual({ indexed: id });
		await stepResult(instance, STEP.markDone);
		await expectNoResult(instance, STEP.summariseFallback);
		// #8: the live updates after mark processing and after mark done; no failure, so no notify failed.
		expect(await stepResult(instance, STEP.notifyProcessing)).toEqual(NOTIFIED);
		expect(await stepResult(instance, STEP.notifyDone)).toEqual(NOTIFIED);
		await expectNoResult(instance, STEP.notifyFailed);
		await expectNoResult(instance, STEP.embedTitleOnly);
		const link = await getLink(id);
		expect(link?.title).not.toBe(FALLBACK_TITLE);
		expect(link?.summary).toBe(DEFAULT_SUMMARY.summary);
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('does not store the page text in D1 (only title and screenshot key)', async () => {
		mockSiteverify(true);
		const id = 'workflow-no-text-1';
		const url = 'https://example.com/workflow-no-text';

		await using _instance = await runLink(id, url, {
			readPage: { result: { title: 'Title only', text: 'secret page body', finalUrl: url } },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(JSON.stringify(link)).not.toContain('secret page body');
	});
});

describe('ProcessLink Workflow: screenshot of the final URL, after read page (#29)', () => {
	it('takes the screenshot after read page returned another final URL, and checks that final address first', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-final-url-1';

		await using instance = await runLink(id, 'https://example.com/workflow-final-url', {
			readPage: { result: { title: 'Moved', text: 'page text', finalUrl: 'https://example.org/final' } },
		});

		await stepResult(instance, STEP.checkFinalAddress);
		expect(await stepResult(instance, STEP.screenshot)).toBe(`screenshots/${id}.jpg`);
		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.title).toBe('Moved');
		expect(link?.screenshot_key).toBe(`screenshots/${id}.jpg`);
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('skips check final address when the final URL has the same host', async () => {
		mockSiteverify(true);
		const id = 'workflow-same-host-1';

		await using instance = await runLink(id, 'https://example.com/workflow-same-host', {
			readPage: { result: { title: 'Same', text: 'page text', finalUrl: 'https://example.com/workflow-same-host/after' } },
		});

		expect((await getLink(id))?.status).toBe('done');
		await expectNoResult(instance, STEP.checkFinalAddress);
	});

	it('ends failed and takes no screenshot when check final address finds a blocked address', async () => {
		mockSiteverify(true);
		const id = 'workflow-final-blocked-1';

		await using instance = await runLink(id, 'https://example.com/workflow-final-blocked', {
			readPage: { result: { title: 'Rebound', text: 'page text', finalUrl: 'https://rebind.example.org/' } },
			checkFinalAddress: { error: new NonRetryableError('blocked_address: rebind.example.org resolves to 127.0.0.1') },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toContain('blocked_address');
		expect(link?.screenshot_key).toBeNull();
		await expectNoResult(instance, STEP.screenshot);
	});
});

describe('ProcessLink Workflow: the address is checked before Browser Run (#29)', () => {
	it('ends failed when check address finds a private address; read page and screenshot never ran', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-check-address-1';

		await using instance = await runLink(id, 'https://a.test/page', {
			checkAddress: { error: new NonRetryableError('blocked_address: a.test resolves to 10.0.0.1') },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toContain('blocked_address');
		expect(link?.screenshot_key).toBeNull();
		await expectNoResult(instance, STEP.readPage);
		await expectNoResult(instance, STEP.screenshot);
		await expectNoResult(instance, STEP.fetchFallback);
		expectOnlySiteverify(fetchSpy, 0);
	});
});

describe('ProcessLink Workflow: the site said no (4xx is not retried, no fallback)', () => {
	it('ends failed with error HTTP 403 when read page fails with NonRetryableError("HTTP 403"); no fallback, no screenshot', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-403-1';

		await using instance = await runLink(id, 'https://example.com/workflow-403', {
			readPage: { error: new NonRetryableError('HTTP 403') },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toContain('HTTP 403');
		expect(link?.title).not.toBe(FALLBACK_TITLE);
		expect(link?.screenshot_key).toBeNull();
		await expectNoResult(instance, STEP.fetchFallback);
		await expectNoResult(instance, STEP.screenshot);
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('does not fall back for a blocked address either, and a redirect to 127.0.0.1 produces no screenshot', async () => {
		mockSiteverify(true);
		const id = 'workflow-blocked-1';

		await using instance = await runLink(id, 'https://example.com/workflow-blocked', {
			readPage: { error: new NonRetryableError('blocked_address: 127.0.0.1') },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toContain('blocked_address');
		await expectNoResult(instance, STEP.screenshot);
		await expectNoResult(instance, STEP.fetchFallback);
		expect(await env.SCREENSHOTS.get(`screenshots/${id}.jpg`)).toBeNull();
	});
});

describe('ProcessLink Workflow: Browser Run failed, the fallback takes over', () => {
	it.each([
		['browser_run_422', new NonRetryableError('browser_run_422: HTML to Markdown conversion failed')],
		['browser_run_bad_reply', new NonRetryableError('browser_run_bad_reply: success false')],
		['browser_run_bad_reply-no-final-url', new NonRetryableError('browser_run_bad_reply: no finalUrl')],
		['browser_run_503 (after its retries)', new Error('browser_run_503: service unavailable')],
		['browser_run_unavailable (after its retries)', new Error('browser_run_unavailable: Network connection lost.')],
	])('runs fetch page (fallback) and convert page (fallback) after %s and ends done with the fallback title', async (label, error) => {
		const fetchSpy = mockSiteverify(true);
		const id = `workflow-fallback-${label.split(' ')[0]}`;
		const url = `https://example.com/${id}`;

		await using instance = await runLink(id, url, { readPage: { error } });

		expect(await stepResult(instance, STEP.fetchFallback)).toEqual({ key: `pages/${id}.html`, finalUrl: url });
		expect(await stepResult(instance, STEP.convertFallback)).toEqual({ title: FALLBACK_TITLE, text: 'fallback text' });
		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.title).toBe(FALLBACK_TITLE);
		expect(link?.screenshot_key).toBe(`screenshots/${id}.jpg`);
		expect(link?.error).toBeNull();
		expectOnlySiteverify(fetchSpy, 0);
	});

	it("carries the fallback's final URL past convert page: a final URL on another host is checked, then screenshotted", async () => {
		mockSiteverify(true);
		const id = 'workflow-fallback-final-1';

		await using instance = await runLink(id, 'https://example.com/workflow-fallback-final', {
			readPage: { error: new NonRetryableError('browser_run_422: conversion failed') },
			fetchFallback: { result: { key: `pages/${id}.html`, finalUrl: 'https://example.org/fallback-final' } },
		});

		await stepResult(instance, STEP.checkFinalAddress);
		expect(await stepResult(instance, STEP.screenshot)).toBe(`screenshots/${id}.jpg`);
		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.title).toBe(FALLBACK_TITLE);
	});

	it('ends failed when the fallback fails too', async () => {
		mockSiteverify(true);
		const id = 'workflow-fallback-fails-1';

		await using _instance = await runLink(id, 'https://example.com/workflow-fallback-fails', {
			readPage: { error: new NonRetryableError('browser_run_422: conversion failed') },
			fetchFallback: { error: new NonRetryableError('HTTP 404') },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toContain('HTTP 404');
	});
});

describe('ProcessLink Workflow: screenshot failure (the decision: a failed screenshot fails the link, #29)', () => {
	it('ends failed when the screenshot step fails, without screenshot_key, even with a browser_run_ error', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-screenshot-failed-1';

		await using _instance = await runLink(id, 'https://example.com/workflow-screenshot-failed', {
			screenshot: { error: new NonRetryableError('browser_run_422: navigation timeout') },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toContain('browser_run_422');
		expect(link?.screenshot_key).toBeNull();
		expect(link?.title).toBeNull();
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('ends failed when the screenshot is rate limited (browser_run_429) on every attempt after read page succeeded; no fallback', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-screenshot-429-1';

		await using instance = await runLink(id, 'https://example.com/workflow-screenshot-429', {
			screenshot: { error: new Error('browser_run_429: rate limited') },
		});

		expect(await stepResult(instance, STEP.readPage)).toEqual(expect.objectContaining({ title: 'T' }));
		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toContain('browser_run_429');
		expect(link?.screenshot_key).toBeNull();
		expect(link?.title).toBeNull();
		await expectNoResult(instance, STEP.fetchFallback);
		await expectNoResult(instance, STEP.convertFallback);
		expectOnlySiteverify(fetchSpy, 0);
	});
});

describe('ProcessLink Workflow: Browser Run pacing (#29)', () => {
	it('exports BROWSER_PACE = "10 seconds" (Free plan: 1 quick action per 10 s) and BROWSER_SLOT_SECONDS = 30', () => {
		expect(BROWSER_PACE).toBe('10 seconds');
		expect(BROWSER_SLOT_SECONDS).toBe(30);
	});

	it('ends done with slot 2 when wait for browser slot and pace browser run are disabled by name', async () => {
		mockSiteverify(true);
		const id = 'workflow-slot-2';

		await using _instance = await runLink(id, 'https://example.com/workflow-slot-2', {}, undefined, { slot: 2 });

		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.screenshot_key).toBe(`screenshots/${id}.jpg`);
	});

	it.each([
		['slot 0', 0],
		['no slot', undefined],
	])('ends done with %s with only pace browser run disabled (no slot sleep)', async (label, slot) => {
		mockSiteverify(true);
		const id = `workflow-${label.replace(' ', '-')}`;

		await using _instance = await runLink(id, `https://example.com/${id}`, {}, undefined, {
			slot,
			sleeps: [{ name: STEP.paceBrowserRun }],
		});

		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.screenshot_key).toBe(`screenshots/${id}.jpg`);
	});

	it('ends done on the fallback path with the pacing sleep disabled by name', async () => {
		mockSiteverify(true);
		const id = 'workflow-paced-fallback-1';

		await using _instance = await runLink(id, 'https://example.com/workflow-paced-fallback', {
			readPage: { error: new NonRetryableError('browser_run_422: conversion failed') },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.title).toBe(FALLBACK_TITLE);
		expect(link?.screenshot_key).toBe(`screenshots/${id}.jpg`);
	});
});

describe('ProcessLink Workflow: a failed link leaves no R2 objects (#29)', () => {
	it('removes screenshots/<id>.jpg, pages/<id>.md and pages/<id>.html when mark done fails for good', async () => {
		mockSiteverify(true);
		const id = 'workflow-remove-objects-1';
		for (const key of linkKeys(id)) await env.SCREENSHOTS.put(key, `object ${key}`);

		await using _instance = await runLink(id, 'https://example.com/workflow-remove-objects', {}, async (m) => {
			await m.mockStepError({ name: STEP.markDone }, new Error('D1 unavailable'));
		});

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		for (const key of linkKeys(id)) expect(await env.SCREENSHOTS.get(key), key).toBeNull();
	});

	it('still completes, failed, for a link that has no objects', async () => {
		mockSiteverify(true);
		const id = 'workflow-remove-nothing-1';

		// runLink returns only after the instance reached `complete`.
		await using _instance = await runLink(id, 'https://example.com/workflow-remove-nothing', {
			readPage: { error: new NonRetryableError('HTTP 404') },
		});

		expect((await getLink(id))?.status).toBe('failed');
		for (const key of linkKeys(id)) expect(await env.SCREENSHOTS.get(key), key).toBeNull();
	});

	it('logs objects_not_removed with the linkId when remove objects fails for good; the link stays failed and the instance completes', async () => {
		mockSiteverify(true);
		const spies = spyOnConsole();
		const id = 'workflow-remove-fails-1';
		await env.SCREENSHOTS.put(`pages/${id}.md`, 'left behind');

		await using _instance = await runLink(
			id,
			'https://example.com/workflow-remove-fails',
			{ readPage: { error: new NonRetryableError('HTTP 404') } },
			async (m) => {
				await m.mockStepError({ name: STEP.removeObjects }, new Error('R2 unavailable'));
			},
		);

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toContain('HTTP 404');
		const notRemoved = loggedLines(spies.warn).filter((line) => line.event === 'objects_not_removed');
		expect(notRemoved.length).toBeGreaterThan(0);
		expect(notRemoved[0].linkId).toBe(id);
	});
});

describe('ProcessLink Workflow: remove objects runs even when mark failed fails for good', () => {
	it('removes the R2 objects of the link although the mark failed step throws on every attempt', async () => {
		mockSiteverify(true);
		const id = 'workflow-mark-failed-throws-1';
		const url = 'https://example.com/workflow-mark-failed-throws';
		for (const key of linkKeys(id)) await env.SCREENSHOTS.put(key, `object ${key}`);
		await insertLink(id, url);

		await using instance = await introspectWorkflowInstance(env.PROCESS_LINK, id);
		await instance.modify(async (m) => {
			await m.disableSleeps(PACING_SLEEPS);
			await mockOutsideSteps(m, id, url, { readPage: { error: new NonRetryableError('HTTP 404') } });
			await m.mockStepError({ name: STEP.markFailed }, new Error('D1 unavailable'));
		});
		await env.PROCESS_LINK.create({ id, params: { linkId: id, url } });
		// markFailed rethrows the mark failed error after its finally block, so the instance ends errored.
		await instance.waitForStatus('errored');

		for (const key of linkKeys(id)) expect(await env.SCREENSHOTS.get(key), key).toBeNull();
	});
});

describe('ProcessLink Workflow: replay of step results cached before #29', () => {
	it('ends done when read page returns { title, text } without finalUrl (the first URL is used)', async () => {
		mockSiteverify(true);
		const id = 'workflow-replay-no-final-1';

		await using instance = await runLink(id, 'https://example.com/workflow-replay-no-final', {
			readPage: { result: { title: 'Old shape', text: 'page text' } },
		});

		expect(await stepResult(instance, STEP.screenshot)).toBe(`screenshots/${id}.jpg`);
		await expectNoResult(instance, STEP.checkFinalAddress);
		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.title).toBe('Old shape');
		expect(link?.screenshot_key).toBe(`screenshots/${id}.jpg`);
	});

	it('ends done with the fallback title when fetch page (fallback) returns a plain key string (old shape)', async () => {
		mockSiteverify(true);
		const id = 'workflow-replay-plain-key-1';

		await using instance = await runLink(id, 'https://example.com/workflow-replay-plain-key', {
			readPage: { error: new NonRetryableError('browser_run_422: conversion failed') },
			fetchFallback: { result: `pages/${id}.html` },
		});

		expect(await stepResult(instance, STEP.convertFallback)).toEqual({ title: FALLBACK_TITLE, text: 'fallback text' });
		await expectNoResult(instance, STEP.checkFinalAddress);
		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.title).toBe(FALLBACK_TITLE);
		expect(link?.screenshot_key).toBe(`screenshots/${id}.jpg`);
	});
});

describe('ProcessLink Workflow: mark failed', () => {
	it('marks the link failed with an error when reading the page fails, and still completes', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-failed-1';

		await using _instance = await runLink(id, 'https://example.com/workflow-failed', {
			readPage: { error: new Error('page unreachable') },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toEqual(expect.any(String));
		expect(link?.error).not.toBe('');
		expect(link?.title).toBeNull();
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('logs link_failed with the linkId when a link fails', async () => {
		const fetchSpy = mockSiteverify(true);
		const spies = spyOnConsole();
		const id = 'workflow-failed-log-1';

		await using _instance = await runLink(id, 'https://example.com/workflow-failed-log', {
			readPage: { error: new Error('page unreachable') },
		});

		const failed = allLoggedLines(spies).filter((line) => line.event === 'link_failed');
		expect(failed.length).toBeGreaterThan(0);
		expect(failed[0].linkId).toBe(id);
		expect(failed[0].error).toEqual(expect.any(String));
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('still marks the link failed when the mark failed step fails once (its own retries), and completes', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-mark-failed-retry-1';

		await using _instance = await runLink(
			id,
			'https://example.com/workflow-mark-failed-retry',
			{ readPage: { error: new Error('page unreachable') } },
			async (m) => {
				await m.mockStepError({ name: STEP.markFailed }, new Error('D1 temporarily unavailable'), 1);
			},
		);

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toEqual(expect.any(String));
		expect(link?.error).not.toBe('');
		expectOnlySiteverify(fetchSpy, 0);
	});
});

describe('ProcessLink Workflow: an empty or failed summary does not fail the link (#5)', () => {
	it('stores the summary of the summarise step with the title and screenshot key; summarise (fallback) never runs', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-summary-saved-1';

		await using instance = await runLink(id, 'https://example.com/workflow-summary-saved', {
			summarise: { result: { summary: 'Text.' } },
			summariseFallback: { result: { summary: 'Fallback text.' } },
		});

		expect(await stepResult(instance, STEP.summarise)).toEqual({ summary: 'Text.' });
		await expectNoResult(instance, STEP.summariseFallback);
		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.summary).toBe('Text.');
		expect(link?.title).toBe('T');
		expect(link?.screenshot_key).toBe(`screenshots/${id}.jpg`);
		expect(link?.error).toBeNull();
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('runs summarise (fallback) when summarise returns { summary: null }, and stores its text', async () => {
		mockSiteverify(true);
		const id = 'workflow-summary-empty-1';

		await using instance = await runLink(id, 'https://example.com/workflow-summary-empty', {
			summarise: { result: { summary: null } },
			summariseFallback: { result: { summary: 'Fallback text.' } },
		});

		expect(await stepResult(instance, STEP.summarise)).toEqual({ summary: null });
		expect(await stepResult(instance, STEP.summariseFallback)).toEqual({ summary: 'Fallback text.' });
		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.summary).toBe('Fallback text.');
		expect(link?.title).toBe('T');
		expect(link?.screenshot_key).toBe(`screenshots/${id}.jpg`);
		expect(link?.error).toBeNull();
	});

	it('ends done with summary NULL and error NULL when summarise and summarise (fallback) both return { summary: null }', async () => {
		mockSiteverify(true);
		const id = 'workflow-summary-empty-both-1';

		await using instance = await runLink(id, 'https://example.com/workflow-summary-empty-both', {
			summarise: { result: { summary: null } },
			summariseFallback: { result: { summary: null } },
		});

		expect(await stepResult(instance, STEP.summarise)).toEqual({ summary: null });
		expect(await stepResult(instance, STEP.summariseFallback)).toEqual({ summary: null });
		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.summary).toBeNull();
		expect(link?.title).toBe('T');
		expect(link?.screenshot_key).toBe(`screenshots/${id}.jpg`);
		expect(link?.error).toBeNull();
	});

	it('runs summarise (fallback) when summarise fails for good, and stores its text', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-summary-fallback-1';

		await using instance = await runLink(id, 'https://example.com/workflow-summary-fallback', {
			summarise: { error: new Error('AiGatewayError: 3040: out of capacity') },
			summariseFallback: { result: { summary: 'Fallback text.' } },
		});

		expect(await stepResult(instance, STEP.summariseFallback)).toEqual({ summary: 'Fallback text.' });
		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.summary).toBe('Fallback text.');
		expect(link?.screenshot_key).toBe(`screenshots/${id}.jpg`);
		expect(link?.error).toBeNull();
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('ends done with summary NULL and error NULL when both summary steps fail, and logs summary_failed with the linkId and the error', async () => {
		const fetchSpy = mockSiteverify(true);
		const spies = spyOnConsole();
		const id = 'workflow-summary-failed-1';

		await using _instance = await runLink(id, 'https://example.com/workflow-summary-failed', {
			summarise: { error: new NonRetryableError('AiGatewayError: 3036: daily neurons used up') },
			summariseFallback: { error: new NonRetryableError('AiGatewayError: 3036: fallback neurons used up') },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.summary).toBeNull();
		expect(link?.error).toBeNull();
		expect(link?.title).toBe('T');
		expect(link?.screenshot_key).toBe(`screenshots/${id}.jpg`);
		const failed = allLoggedLines(spies).filter((line) => line.event === 'summary_failed');
		expect(failed.length).toBeGreaterThan(0);
		expect(failed[0].linkId).toBe(id);
		expect(failed[0].error).toEqual(expect.stringContaining('fallback neurons used up'));
		expect(allLoggedLines(spies).some((line) => line.event === 'link_failed')).toBe(false);
		expectOnlySiteverify(fetchSpy, 0);
	});

	it.each([
		['5028', 'AiGatewayError: 5028: @cf/google/gemma-4-26b-a4b-it was deprecated on 2026-11-05'],
		['5035', 'AiGatewayError: 5035: Model requires Workers Paid plan'],
	])(
		'runs summarise (fallback) after a permanent %s error (NonRetryableError) and ends done with its text (#32)',
		async (code, message) => {
			const fetchSpy = mockSiteverify(true);
			const spies = spyOnConsole();
			const id = `workflow-summary-permanent-${code}`;

			await using instance = await runLink(id, `https://example.com/${id}`, {
				summarise: { error: new NonRetryableError(message) },
				summariseFallback: { result: { summary: 'Fallback text.' } },
			});

			expect(await stepResult(instance, STEP.summariseFallback)).toEqual({ summary: 'Fallback text.' });
			const link = await getLink(id);
			expect(link?.status).toBe('done');
			expect(link?.summary).toBe('Fallback text.');
			expect(link?.error).toBeNull();
			const lines = allLoggedLines(spies);
			const fallback = lines.filter((line) => line.event === 'summary_fallback');
			expect(fallback.length).toBeGreaterThan(0);
			expect(fallback[0].linkId).toBe(id);
			expect(fallback[0].reason).toEqual(expect.stringContaining(code));
			expect(lines.some((line) => line.event === 'summary_failed')).toBe(false);
			expectOnlySiteverify(fetchSpy, 0);
		},
	);

	it("logs summary_fallback with the linkId, reason 'summary_empty' and the gateway when summarise returns { summary: null } (#32)", async () => {
		mockSiteverify(true);
		const spies = spyOnConsole();
		const id = 'workflow-summary-fallback-log-1';

		await using instance = await runLink(id, 'https://example.com/workflow-summary-fallback-log', {
			summarise: { result: { summary: null } },
			summariseFallback: { result: { summary: 'Fallback text.' } },
		});

		expect(await stepResult(instance, STEP.summariseFallback)).toEqual({ summary: 'Fallback text.' });
		const fallback = allLoggedLines(spies).filter((line) => line.event === 'summary_fallback');
		expect(fallback.length).toBeGreaterThan(0);
		expect(fallback[0].linkId).toBe(id);
		expect(fallback[0].reason).toBe('summary_empty');
		expect(fallback[0].gateway).toBe(env.AI_GATEWAY);
		expect((await getLink(id))?.summary).toBe('Fallback text.');
	});

	it('logs no summary_fallback when summarise returns text (#32)', async () => {
		mockSiteverify(true);
		const spies = spyOnConsole();
		const id = 'workflow-summary-no-fallback-log-1';

		await using instance = await runLink(id, 'https://example.com/workflow-summary-no-fallback-log', {
			summarise: { result: { summary: 'Text.' } },
			summariseFallback: { result: { summary: 'Fallback text.' } },
		});

		expect(await stepResult(instance, STEP.summarise)).toEqual({ summary: 'Text.' });
		expect((await getLink(id))?.summary).toBe('Text.');
		expect(allLoggedLines(spies).some((line) => line.event === 'summary_fallback')).toBe(false);
	});

	it('ends failed when screenshot fails, and neither summary step runs (no AI spend on a failed link)', async () => {
		mockSiteverify(true);
		const id = 'workflow-summary-no-spend-1';

		await using instance = await runLink(id, 'https://example.com/workflow-summary-no-spend', {
			screenshot: { error: new NonRetryableError('browser_run_422: navigation timeout') },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.summary).toBeNull();
		await expectNoResult(instance, STEP.summarise);
		await expectNoResult(instance, STEP.summariseFallback);
	});
});

describe('ProcessLink Workflow: the search index (#6: done includes the search index, PRD 7)', () => {
	it('runs embed and index after the summary and before mark done, and ends done with the summary', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-search-index-1';

		await using instance = await runLink(id, 'https://example.com/workflow-search-index', {
			summarise: { result: { summary: 'Indexed text.' } },
		});

		expect(await stepResult(instance, STEP.summarise)).toEqual({ summary: 'Indexed text.' });
		expect(await stepResult(instance, STEP.embed)).toEqual(DEFAULT_EMBEDDING);
		expect(await stepResult(instance, STEP.index)).toEqual({ indexed: id });
		await stepResult(instance, STEP.markDone);
		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.summary).toBe('Indexed text.');
		expect(link?.error).toBeNull();
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('ends failed when embed fails for good; index and mark done gave no result, and the R2 objects are removed', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-embed-fails-1';
		for (const key of linkKeys(id)) await env.SCREENSHOTS.put(key, `object ${key}`);

		await using instance = await runLink(id, 'https://example.com/workflow-embed-fails', {
			embed: { error: new Error('AiGatewayError: 3040: out of capacity') },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toContain('3040');
		await expectNoResult(instance, STEP.index);
		await expectNoResult(instance, STEP.markDone);
		for (const key of linkKeys(id)) expect(await env.SCREENSHOTS.get(key), key).toBeNull();
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('ends failed when embed throws a permanent NonRetryableError (3036 daily neurons used up)', async () => {
		mockSiteverify(true);
		const id = 'workflow-embed-permanent-1';

		await using instance = await runLink(id, 'https://example.com/workflow-embed-permanent', {
			embed: { error: new NonRetryableError('AiGatewayError: 3036: You have used up your daily free allocation') },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toContain('3036');
		await expectNoResult(instance, STEP.index);
		await expectNoResult(instance, STEP.markDone);
	});

	it('ends failed when index fails for good; mark done gave no result', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-index-fails-1';

		await using instance = await runLink(id, 'https://example.com/workflow-index-fails', {
			index: { error: new Error('VECTOR_UPSERT_ERROR: index unavailable') },
		});

		expect(await stepResult(instance, STEP.embed)).toEqual(DEFAULT_EMBEDDING);
		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toContain('VECTOR_UPSERT_ERROR');
		await expectNoResult(instance, STEP.markDone);
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('never embeds a link whose screenshot failed (no AI spend on a failed link)', async () => {
		mockSiteverify(true);
		const id = 'workflow-embed-no-spend-1';

		await using instance = await runLink(id, 'https://example.com/workflow-embed-no-spend', {
			screenshot: { error: new NonRetryableError('browser_run_422: navigation timeout') },
		});

		expect((await getLink(id))?.status).toBe('failed');
		await expectNoResult(instance, STEP.embed);
		await expectNoResult(instance, STEP.index);
	});

	it('still embeds and indexes a link whose summary steps both came back empty (done, summary NULL)', async () => {
		mockSiteverify(true);
		const id = 'workflow-embed-no-summary-1';

		await using instance = await runLink(id, 'https://example.com/workflow-embed-no-summary', {
			summarise: { result: { summary: null } },
			summariseFallback: { result: { summary: null } },
		});

		expect(await stepResult(instance, STEP.embed)).toEqual(DEFAULT_EMBEDDING);
		expect(await stepResult(instance, STEP.index)).toEqual({ indexed: id });
		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.summary).toBeNull();
	});
});

describe('ProcessLink Workflow: a failed embed or index still fails the link (#35, criterion 2: kept, PRD 7)', () => {
	it('does not run remove vector after embed failed for good, because index never returned', async () => {
		mockSiteverify(true);
		const id = 'workflow-embed-no-remove-vector-1';

		await using instance = await runLink(id, 'https://example.com/workflow-embed-no-remove-vector', {
			embed: { error: new Error('AiGatewayError: 3040: out of capacity') },
		});

		expect((await getLink(id))?.status).toBe('failed');
		await stepResult(instance, STEP.removeObjects);
		await expectNoResult(instance, STEP.removeVector);
	});

	it('does not run remove vector after index failed for good, because index never returned', async () => {
		mockSiteverify(true);
		const id = 'workflow-index-no-remove-vector-1';

		await using instance = await runLink(id, 'https://example.com/workflow-index-no-remove-vector', {
			index: { error: new Error('VECTOR_UPSERT_ERROR: index unavailable') },
		});

		expect((await getLink(id))?.status).toBe('failed');
		await stepResult(instance, STEP.removeObjects);
		await expectNoResult(instance, STEP.removeVector);
	});

	it('does not run remove vector for a link that ends done', async () => {
		mockSiteverify(true);
		const id = 'workflow-done-no-remove-vector-1';

		await using instance = await runLink(id, 'https://example.com/workflow-done-no-remove-vector');

		expect((await getLink(id))?.status).toBe('done');
		await expectNoResult(instance, STEP.removeVector);
	});
});

describe('ProcessLink Workflow: the vector of a link that fails after index is removed (#35)', () => {
	it('runs remove vector, which returns { removed: id }, when mark done fails for good after index', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-remove-vector-1';

		await using instance = await runLink(id, 'https://example.com/workflow-remove-vector', {}, async (m) => {
			await m.mockStepError({ name: STEP.markDone }, new Error('D1 unavailable'));
		});

		expect(await stepResult(instance, STEP.index)).toEqual({ indexed: id });
		expect(await stepResult(instance, STEP.removeVector)).toEqual({ removed: id });
		await stepResult(instance, STEP.removeObjects);
		expect((await getLink(id))?.status).toBe('failed');
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('still runs remove objects and remove vector when mark done and mark failed both fail for good after index', async () => {
		mockSiteverify(true);
		const id = 'workflow-remove-vector-mark-failed-throws-1';
		const url = 'https://example.com/workflow-remove-vector-mark-failed-throws';
		for (const key of linkKeys(id)) await env.SCREENSHOTS.put(key, `object ${key}`);
		await insertLink(id, url);

		await using instance = await introspectWorkflowInstance(env.PROCESS_LINK, id);
		await instance.modify(async (m) => {
			await m.disableSleeps(PACING_SLEEPS);
			await mockOutsideSteps(m, id, url);
			await m.mockStepError({ name: STEP.markDone }, new Error('D1 unavailable'));
			await m.mockStepError({ name: STEP.markFailed }, new Error('D1 unavailable'));
		});
		await env.PROCESS_LINK.create({ id, params: { linkId: id, url } });
		// markFailed rethrows the mark failed error after its finally block, so the instance ends errored.
		await instance.waitForStatus('errored');

		expect(await stepResult(instance, STEP.removeVector)).toEqual({ removed: id });
		for (const key of linkKeys(id)) expect(await env.SCREENSHOTS.get(key), key).toBeNull();
	});

	it('logs vector_not_removed with the linkId when remove vector fails for good; the link stays failed and the instance completes', async () => {
		mockSiteverify(true);
		const spies = spyOnConsole();
		const id = 'workflow-remove-vector-fails-1';

		// runLink returns only after the instance reached `complete`.
		await using instance = await runLink(
			id,
			'https://example.com/workflow-remove-vector-fails',
			{ removeVector: { error: new Error('VECTOR_DELETE_ERROR: unavailable') } },
			async (m) => {
				await m.mockStepError({ name: STEP.markDone }, new Error('D1 unavailable'));
			},
		);

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		await stepResult(instance, STEP.removeObjects);
		const notRemoved = loggedLines(spies.warn).filter((line) => line.event === 'vector_not_removed');
		expect(notRemoved.length).toBeGreaterThan(0);
		expect(notRemoved[0].linkId).toBe(id);
	});
});

describe('ProcessLink Workflow: notifies the owner StashAgent of each status (#8)', () => {
	it('runs notify failed (not notify done) after mark failed for a failing link', async () => {
		mockSiteverify(true);
		const id = 'workflow-notify-failed-1';

		await using instance = await runLink(id, 'https://example.com/workflow-notify-failed', {
			readPage: { error: new NonRetryableError('HTTP 404') },
		});

		expect((await getLink(id))?.status).toBe('failed');
		expect(await stepResult(instance, STEP.notifyProcessing)).toEqual(NOTIFIED);
		await stepResult(instance, STEP.markFailed);
		expect(await stepResult(instance, STEP.notifyFailed)).toEqual(NOTIFIED);
		await expectNoResult(instance, STEP.notifyDone);
	});

	it('runs notify failed, not notify done, when mark done fails for good (notify done comes after mark done)', async () => {
		mockSiteverify(true);
		const id = 'workflow-notify-mark-done-fails-1';

		await using instance = await runLink(id, 'https://example.com/workflow-notify-mark-done-fails', {}, async (m) => {
			await m.mockStepError({ name: STEP.markDone }, new Error('D1 unavailable'));
		});

		expect((await getLink(id))?.status).toBe('failed');
		expect(await stepResult(instance, STEP.notifyFailed)).toEqual(NOTIFIED);
		await expectNoResult(instance, STEP.notifyDone);
	});

	it('still runs notify failed when mark failed fails for good (it runs in the finally block)', async () => {
		mockSiteverify(true);
		const id = 'workflow-notify-mark-failed-throws-1';
		const url = 'https://example.com/workflow-notify-mark-failed-throws';
		await insertLink(id, url);

		await using instance = await introspectWorkflowInstance(env.PROCESS_LINK, id);
		await instance.modify(async (m) => {
			await m.disableSleeps(PACING_SLEEPS);
			await mockOutsideSteps(m, id, url, { readPage: { error: new NonRetryableError('HTTP 404') } });
			await m.mockStepError({ name: STEP.markFailed }, new Error('D1 unavailable'));
		});
		await env.PROCESS_LINK.create({ id, params: { linkId: id, url } });
		// markFailed rethrows the mark failed error after its finally block, so the instance ends errored.
		await instance.waitForStatus('errored');

		expect(await stepResult(instance, STEP.notifyFailed)).toEqual(NOTIFIED);
		await expectNoResult(instance, STEP.notifyDone);
	});

	it('leaves the link done, logs notify_failed with linkId and status, and completes when notify done fails for good', async () => {
		mockSiteverify(true);
		const spies = spyOnConsole();
		const id = 'workflow-notify-done-fails-1';

		// runLink returns only after the instance reached `complete`.
		await using instance = await runLink(id, 'https://example.com/workflow-notify-done-fails', {
			notifyDone: { error: new Error('agent unavailable') },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.error).toBeNull();
		const failed = allLoggedLines(spies).filter((line) => line.event === 'notify_failed');
		expect(failed.length).toBeGreaterThan(0);
		expect(failed[0].linkId).toBe(id);
		expect(failed[0].status).toBe('done');
		await expectNoResult(instance, STEP.notifyFailed);
		await expectNoResult(instance, STEP.markFailed);
		await expectNoResult(instance, STEP.removeObjects);
		expect(allLoggedLines(spies).some((line) => line.event === 'link_failed')).toBe(false);
	});

	it('still ends done and logs notify_failed when notify processing fails for good (a live update never fails a link)', async () => {
		mockSiteverify(true);
		const spies = spyOnConsole();
		const id = 'workflow-notify-processing-fails-1';

		await using instance = await runLink(id, 'https://example.com/workflow-notify-processing-fails', {
			notifyProcessing: { error: new Error('agent unavailable') },
		});

		expect((await getLink(id))?.status).toBe('done');
		expect(await stepResult(instance, STEP.notifyDone)).toEqual(NOTIFIED);
		const failed = allLoggedLines(spies).filter((line) => line.event === 'notify_failed');
		expect(failed.length).toBeGreaterThan(0);
		expect(failed[0].linkId).toBe(id);
		expect(failed[0].status).toBe('processing');
	});

	it('still ends failed with the original error when notify failed fails for good', async () => {
		mockSiteverify(true);
		const spies = spyOnConsole();
		const id = 'workflow-notify-failed-fails-1';

		await using _instance = await runLink(id, 'https://example.com/workflow-notify-failed-fails', {
			readPage: { error: new NonRetryableError('HTTP 404') },
			notifyFailed: { error: new Error('agent unavailable') },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toContain('HTTP 404');
		const failed = allLoggedLines(spies).filter((line) => line.event === 'notify_failed');
		expect(failed.length).toBeGreaterThan(0);
		expect(failed[0].status).toBe('failed');
	});

	it(
		'a socket open to the owner agent (GET /api/live) sees processing, then done, for a real Workflow run',
		{ timeout: 20_000 },
		async () => {
			mockSiteverify(true);
			spyOnConsole();
			// A UUID: the agent ignores any other link id.
			const id = uniqueId();
			const socket = await openLive(env);
			try {
				await using _instance = await runLink(id, `https://example.com/workflow-live-${id}`, { notify: 'real' });

				const processing = await socket.next(isLinkStatus(id, 'processing'), 5000);
				const done = await socket.next(isLinkStatus(id, 'done'), 5000);
				expect(processing).toEqual({ type: 'link_status', linkId: id, status: 'processing' });
				expect(done).toEqual({ type: 'link_status', linkId: id, status: 'done' });
				expect(socket.frames.indexOf(processing)).toBeLessThan(socket.frames.indexOf(done));
				expect(socket.frames.some(isLinkStatus(id, 'failed'))).toBe(false);
			} finally {
				socket.close();
			}
		},
	);
});

describe('ProcessLink Workflow: a Guardrails block (2016/2017) of the embedding falls back to the title (#8)', () => {
	it.each([
		['2016', BLOCKED_2016],
		['2017', BLOCKED_2017],
	])('runs embed (title only) after embed is blocked with %s, indexes its vector and ends done', async (code, message) => {
		const fetchSpy = mockSiteverify(true);
		const id = `workflow-embed-blocked-${code}`;

		await using instance = await runLink(id, `https://example.com/${id}`, {
			embed: { error: new NonRetryableError(message) },
		});

		expect(await stepResult(instance, STEP.embedTitleOnly)).toEqual(TITLE_EMBEDDING);
		expect(await stepResult(instance, STEP.index)).toEqual({ indexed: id });
		await stepResult(instance, STEP.markDone);
		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.error).toBeNull();
		expect(link?.title).toBe('T');
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('ends failed with an error naming 2016 when embed and embed (title only) are both blocked', async () => {
		mockSiteverify(true);
		const id = 'workflow-embed-blocked-both-1';

		await using instance = await runLink(id, 'https://example.com/workflow-embed-blocked-both', {
			embed: { error: new NonRetryableError(BLOCKED_2016) },
			embedTitleOnly: { error: new NonRetryableError(BLOCKED_2016) },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toContain('2016');
		await expectNoResult(instance, STEP.index);
		await expectNoResult(instance, STEP.markDone);
		expect(await stepResult(instance, STEP.notifyFailed)).toEqual(NOTIFIED);
	});

	it('does not run embed (title only) when embed fails with another error (3040); the link ends failed', async () => {
		mockSiteverify(true);
		const id = 'workflow-embed-other-error-1';

		await using instance = await runLink(id, 'https://example.com/workflow-embed-other-error', {
			embed: { error: new Error('AiGatewayError: 3040: out of capacity') },
		});

		expect((await getLink(id))?.status).toBe('failed');
		await expectNoResult(instance, STEP.embedTitleOnly);
	});

	it('does not run embed (title only) for a permanent error that is not a block (3036)', async () => {
		mockSiteverify(true);
		const id = 'workflow-embed-3036-no-title-1';

		await using instance = await runLink(id, 'https://example.com/workflow-embed-3036-no-title', {
			embed: { error: new NonRetryableError('AiGatewayError: 3036: You have used up your daily free allocation') },
		});

		expect((await getLink(id))?.status).toBe('failed');
		await expectNoResult(instance, STEP.embedTitleOnly);
	});
});

describe('ProcessLink Workflow: an instance whose row is gone writes nothing (#41 review)', () => {
	it('ends complete after mark processing finds no row, logs link_gone and runs no screenshot, index, mark done or notify processing', async () => {
		const fetchSpy = mockSiteverify(true);
		const spies = spyOnConsole();
		// No insertLink: the link was queued again under a new id (requeueStaleLink), so this id has no row.
		const id = 'workflow-row-gone-1';
		const url = 'https://example.com/workflow-row-gone';

		await using instance = await introspectWorkflowInstance(env.PROCESS_LINK, id);
		await instance.modify(async (m) => {
			await m.disableSleeps(PACING_SLEEPS);
			await mockOutsideSteps(m, id, url);
		});
		await env.PROCESS_LINK.create({ id, params: { linkId: id, url } });
		await instance.waitForStatus('complete');

		expect(await stepResult(instance, STEP.markProcessing)).toEqual({ gone: true });
		await expectNoResult(instance, STEP.notifyProcessing);
		await expectNoResult(instance, STEP.screenshot);
		await expectNoResult(instance, STEP.index);
		await expectNoResult(instance, STEP.markDone);
		await expectNoResult(instance, STEP.markFailed);
		for (const key of linkKeys(id)) expect(await env.SCREENSHOTS.get(key), key).toBeNull();
		expect(await getLink(id)).toBeNull();
		const gone = allLoggedLines(spies).filter((line) => line.event === 'link_gone');
		expect(gone.length).toBeGreaterThan(0);
		expect(gone[0].linkId).toBe(id);
		expectOnlySiteverify(fetchSpy, 0);
	});
});

/** The LinkMetrics the `record metrics` step returns (#10): status, reason, step times in ms, AI latency, total. */
type Recorded = {
	linkId: string;
	status: 'done' | 'failed';
	reason: string;
	source: string;
	total: number;
	read: number;
	screenshot: number;
	summary: number;
	embed: number;
	index: number;
	ai: number;
};

/** Reads the LinkMetrics of the `record metrics` step (its result is `{ recorded }`, #10). */
async function recorded(instance: StepWaiter): Promise<Recorded> {
	const result = (await stepResult(instance, STEP.recordMetrics)) as { recorded: Recorded } | undefined;
	expect(result?.recorded, 'record metrics gave no { recorded }').toBeTypeOf('object');
	return (result as { recorded: Recorded }).recorded;
}

/** Step mocks whose results carry `ms`: read 100, screenshot 200, summarise 300, embed 40, index 5 (#10). */
function timedMocks(id: string, url: string): StepMocks {
	return {
		readPage: { result: { title: 'T', text: 'page text', finalUrl: url, ms: 100 } },
		screenshot: { result: { key: `screenshots/${id}.jpg`, ms: 200 } },
		summarise: { result: { summary: 'A summary.', ms: 300 } },
		embed: { result: { vector: fakeVector(), ms: 40 } },
		index: { result: { indexed: id, ms: 5 } },
	};
}

describe('ProcessLink Workflow: one data point per link that ends (#10)', () => {
	it('records status done, reason empty, each step time, ai = summary + embed and a total >= 0; the link ends done', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-metrics-done-1';
		const url = 'https://example.com/workflow-metrics-done';

		await using instance = await runLink(id, url, timedMocks(id, url));

		const m = await recorded(instance);
		expect(m).toMatchObject({
			linkId: id,
			status: 'done',
			reason: '',
			source: 'workflow',
			read: 100,
			screenshot: 200,
			summary: 300,
			embed: 40,
			index: 5,
			ai: 340,
		});
		expect(typeof m.total).toBe('number');
		expect(m.total).toBeGreaterThanOrEqual(0);
		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.title).toBe('T');
		expect(link?.summary).toBe('A summary.');
		expect(link?.screenshot_key).toBe(`screenshots/${id}.jpg`);
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('records status failed, reason http_404 and 0 for every later step when read page fails with HTTP 404', async () => {
		mockSiteverify(true);
		spyOnConsole();
		const id = 'workflow-metrics-404-1';
		const url = 'https://example.com/workflow-metrics-404';

		await using instance = await runLink(id, url, { ...timedMocks(id, url), readPage: { error: new NonRetryableError('HTTP 404') } });

		const m = await recorded(instance);
		expect(m).toMatchObject({
			linkId: id,
			status: 'failed',
			reason: 'http_404',
			source: 'workflow',
			read: 0,
			screenshot: 0,
			summary: 0,
			embed: 0,
			index: 0,
			ai: 0,
		});
		expect(m.total).toBeGreaterThanOrEqual(0);
		expect((await getLink(id))?.status).toBe('failed');
	});

	it('keeps the times of the steps that ran before a failure (embed fails for good: read, screenshot and summary counted)', async () => {
		mockSiteverify(true);
		spyOnConsole();
		const id = 'workflow-metrics-embed-fails-1';
		const url = 'https://example.com/workflow-metrics-embed-fails';

		await using instance = await runLink(id, url, {
			...timedMocks(id, url),
			embed: { error: new NonRetryableError('AiGatewayError: 3036: You have used up your daily free allocation') },
		});

		const m = await recorded(instance);
		expect(m).toMatchObject({ status: 'failed', read: 100, screenshot: 200, summary: 300, embed: 0, index: 0, ai: 300 });
		expect(m.reason).not.toBe('');
		expect((await getLink(id))?.status).toBe('failed');
	});

	it('adds both fallback steps to the read time (fetch page 7 + convert page 11 = 18)', async () => {
		mockSiteverify(true);
		spyOnConsole();
		const id = 'workflow-metrics-fallback-1';
		const url = 'https://example.com/workflow-metrics-fallback';

		await using instance = await runLink(id, url, {
			...timedMocks(id, url),
			readPage: { error: new NonRetryableError('browser_run_422: HTML to Markdown conversion failed') },
			fetchFallback: { result: { key: `pages/${id}.html`, finalUrl: url, ms: 7 } },
			convertFallback: { result: { title: FALLBACK_TITLE, text: 'fallback text', ms: 11 } },
		});

		const m = await recorded(instance);
		expect(m).toMatchObject({ status: 'done', read: 18, screenshot: 200 });
		expect((await getLink(id))?.title).toBe(FALLBACK_TITLE);
	});

	it('adds the summarise and summarise (fallback) times (30 + 50 = 80) and counts them in ai', async () => {
		mockSiteverify(true);
		spyOnConsole();
		const id = 'workflow-metrics-summary-fallback-1';
		const url = 'https://example.com/workflow-metrics-summary-fallback';

		await using instance = await runLink(id, url, {
			...timedMocks(id, url),
			summarise: { result: { summary: null, ms: 30 } },
			summariseFallback: { result: { summary: 'Fallback summary.', ms: 50 } },
		});

		const m = await recorded(instance);
		expect(m).toMatchObject({ status: 'done', summary: 80, embed: 40, ai: 120 });
		expect((await getLink(id))?.summary).toBe('Fallback summary.');
	});

	it('counts embed (title only) as embed time after a Guardrails block of embed', async () => {
		mockSiteverify(true);
		spyOnConsole();
		const id = 'workflow-metrics-embed-title-1';
		const url = 'https://example.com/workflow-metrics-embed-title';

		await using instance = await runLink(id, url, {
			...timedMocks(id, url),
			embed: { error: new NonRetryableError(BLOCKED_2016) },
			embedTitleOnly: { result: { vector: fakeVector(0.02), ms: 9 } },
		});

		const m = await recorded(instance);
		expect(m).toMatchObject({ status: 'done', embed: 9, ai: 309 });
	});

	it('counts 0 for a step result without ms (a result cached before #10)', async () => {
		mockSiteverify(true);
		const id = 'workflow-metrics-no-ms-1';

		await using instance = await runLink(id, 'https://example.com/workflow-metrics-no-ms');

		const m = await recorded(instance);
		expect(m).toMatchObject({ status: 'done', read: 0, screenshot: 0, summary: 0, embed: 0, index: 0, ai: 0 });
	});

	it('still ends done with screenshot_key set and screenshot time 0 when screenshot returns a plain key string (old shape)', async () => {
		mockSiteverify(true);
		const id = 'workflow-metrics-old-screenshot-1';
		const url = 'https://example.com/workflow-metrics-old-screenshot';

		await using instance = await runLink(id, url, { ...timedMocks(id, url), screenshot: { result: `screenshots/${id}.jpg` } });

		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.screenshot_key).toBe(`screenshots/${id}.jpg`);
		expect(link?.error).toBeNull();
		const m = await recorded(instance);
		expect(m).toMatchObject({ status: 'done', screenshot: 0, read: 100 });
	});

	it('stores the key, not the { key, ms } object, as screenshot_key when screenshot returns the new shape', async () => {
		mockSiteverify(true);
		const id = 'workflow-metrics-new-screenshot-1';
		const url = 'https://example.com/workflow-metrics-new-screenshot';

		await using _instance = await runLink(id, url, timedMocks(id, url));

		expect((await getLink(id))?.screenshot_key).toBe(`screenshots/${id}.jpg`);
	});
});

describe('ProcessLink Workflow: metrics never fail a link (#10)', () => {
	it('leaves the link done, logs metrics_failed with the linkId and still ran notify done when record metrics fails for good', async () => {
		mockSiteverify(true);
		const spies = spyOnConsole();
		const id = 'workflow-metrics-step-fails-1';
		const url = 'https://example.com/workflow-metrics-step-fails';

		await using instance = await runLink(id, url, timedMocks(id, url), async (m) => {
			await m.mockStepError({ name: STEP.recordMetrics }, new Error('analytics engine unavailable'));
		});

		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.error).toBeNull();
		expect(await stepResult(instance, STEP.notifyDone)).toEqual(NOTIFIED);
		await expectNoResult(instance, STEP.markFailed);
		await expectNoResult(instance, STEP.notifyFailed);
		const failed = allLoggedLines(spies).filter((line) => line.event === 'metrics_failed');
		expect(failed.length).toBeGreaterThan(0);
		expect(failed[0].linkId).toBe(id);
		expect(allLoggedLines(spies).some((line) => line.event === 'link_failed')).toBe(false);
	});

	it('leaves a failed link failed with its original error when record metrics fails for good', async () => {
		mockSiteverify(true);
		const spies = spyOnConsole();
		const id = 'workflow-metrics-step-fails-2';
		const url = 'https://example.com/workflow-metrics-step-fails-2';

		await using instance = await runLink(id, url, { readPage: { error: new NonRetryableError('HTTP 404') } }, async (m) => {
			await m.mockStepError({ name: STEP.recordMetrics }, new Error('analytics engine unavailable'));
		});

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toContain('HTTP 404');
		expect(await stepResult(instance, STEP.notifyFailed)).toEqual(NOTIFIED);
		expect(allLoggedLines(spies).some((line) => line.event === 'metrics_failed')).toBe(true);
	});

	it('records no data point for an instance whose row is gone (nothing was processed)', async () => {
		mockSiteverify(true);
		spyOnConsole();
		const id = 'workflow-metrics-row-gone-1';
		const url = 'https://example.com/workflow-metrics-row-gone';

		await using instance = await introspectWorkflowInstance(env.PROCESS_LINK, id);
		await instance.modify(async (m) => {
			await m.disableSleeps(PACING_SLEEPS);
			await mockOutsideSteps(m, id, url);
		});
		await env.PROCESS_LINK.create({ id, params: { linkId: id, url } });
		await instance.waitForStatus('complete');

		expect(await stepResult(instance, STEP.markProcessing)).toEqual({ gone: true });
		await expectNoResult(instance, STEP.recordMetrics);
	});
});
