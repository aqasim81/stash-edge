import { introspectWorkflowInstance } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { allLoggedLines, expectOnlySiteverify, getLink, insertLink, mockSiteverify, spyOnConsole } from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

/** The Workflow's step names, as in the plan's step table. */
const STEP = {
	markProcessing: 'mark processing',
	screenshot: 'screenshot',
	readPage: 'read page',
	fetchFallback: 'fetch page (fallback)',
	convertFallback: 'convert page (fallback)',
	markDone: 'mark done',
	markFailed: 'mark failed',
} as const;

/** A mocked step: its result, or the error it throws on every attempt. */
type StepMock = { result: unknown } | { error: Error };

/** Mocks for the four outside-service steps; a missing entry gets a default success. */
type StepMocks = { screenshot?: StepMock; readPage?: StepMock; fetchFallback?: StepMock; convertFallback?: StepMock };

/** The modifier passed to `instance.modify()`. */
type Modifier = Parameters<Parameters<Awaited<ReturnType<typeof introspectWorkflowInstance>>['modify']>[0]>[0];

/** The title a fallback mock returns; a link must never end with it when the fallback is not meant to run. */
const FALLBACK_TITLE = 'Fallback title';

/**
 * Mocks every step that calls an outside service (Browser Run, the site, Workers AI), so no test starts the local
 * Chrome or reaches Workers AI. Retry delays are off.
 */
async function mockOutsideSteps(m: Modifier, id: string, mocks: StepMocks = {}): Promise<void> {
	await m.disableRetryDelays();
	const all: [string, StepMock][] = [
		[STEP.screenshot, mocks.screenshot ?? { result: `screenshots/${id}.jpg` }],
		[STEP.readPage, mocks.readPage ?? { result: { title: 'T', text: 'page text' } }],
		[STEP.fetchFallback, mocks.fetchFallback ?? { result: `pages/${id}.html` }],
		[STEP.convertFallback, mocks.convertFallback ?? { result: { title: FALLBACK_TITLE, text: 'fallback text' } }],
	];
	for (const [name, mock] of all) {
		if ('error' in mock) await m.mockStepError({ name }, mock.error);
		else await m.mockStepResult({ name }, mock.result);
	}
}

/** Waits for a step's result, failing (instead of hanging) if the step never ran under that name. */
async function stepResult(instance: { waitForStepResult(step: { name: string }): Promise<unknown> }, name: string): Promise<unknown> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`step "${name}" did not run`)), 3000);
	});
	try {
		return await Promise.race([instance.waitForStepResult({ name }), timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/** Inserts a queued link, starts its Workflow with the given step mocks and waits until it completes. */
async function runLink(id: string, url: string, mocks: StepMocks = {}, extra?: (m: Modifier) => Promise<void>) {
	await insertLink(id, url);
	const instance = await introspectWorkflowInstance(env.PROCESS_LINK, id);
	try {
		await instance.modify(async (m) => {
			await mockOutsideSteps(m, id, mocks);
			if (extra) await extra(m);
		});
		await env.PROCESS_LINK.create({ id, params: { linkId: id, url } });
		// run() catches every error and runs 'mark failed', so the instance ends complete, not errored.
		await instance.waitForStatus('complete');
		return instance;
	} catch (e) {
		await instance[Symbol.asyncDispose]();
		throw e;
	}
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

	it('runs the steps of the plan, by name: mark processing, screenshot, read page, mark done', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-step-names-1';

		await using instance = await runLink(id, 'https://example.com/workflow-step-names');

		await stepResult(instance, STEP.markProcessing);
		expect(await stepResult(instance, STEP.screenshot)).toBe(`screenshots/${id}.jpg`);
		expect(await stepResult(instance, STEP.readPage)).toEqual({ title: 'T', text: 'page text' });
		await stepResult(instance, STEP.markDone);
		expect((await getLink(id))?.title).not.toBe(FALLBACK_TITLE);
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('does not store the page text in D1 (only title and screenshot key)', async () => {
		mockSiteverify(true);
		const id = 'workflow-no-text-1';

		await using _instance = await runLink(id, 'https://example.com/workflow-no-text', {
			readPage: { result: { title: 'Title only', text: 'secret page body' } },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(JSON.stringify(link)).not.toContain('secret page body');
	});
});

describe('ProcessLink Workflow: the site said no (4xx is not retried, no fallback)', () => {
	it('ends failed with error HTTP 403 when read page fails with NonRetryableError("HTTP 403"); the fallback steps do not run', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-403-1';

		await using _instance = await runLink(id, 'https://example.com/workflow-403', {
			readPage: { error: new NonRetryableError('HTTP 403') },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toContain('HTTP 403');
		expect(link?.title).not.toBe(FALLBACK_TITLE);
		expect(link?.screenshot_key).toBeNull();
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('does not fall back for a blocked address either', async () => {
		mockSiteverify(true);
		const id = 'workflow-blocked-1';

		await using _instance = await runLink(id, 'https://example.com/workflow-blocked', {
			readPage: { error: new NonRetryableError('blocked_address: 127.0.0.1') },
		});

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toContain('blocked_address');
	});
});

describe('ProcessLink Workflow: Browser Run failed, the fallback takes over', () => {
	it.each([
		['browser_run_422', new NonRetryableError('browser_run_422: HTML to Markdown conversion failed')],
		['browser_run_bad_reply', new NonRetryableError('browser_run_bad_reply: success false')],
		['browser_run_503 (after its retries)', new Error('browser_run_503: service unavailable')],
		['browser_run_unavailable (after its retries)', new Error('browser_run_unavailable: Network connection lost.')],
	])('runs fetch page (fallback) and convert page (fallback) after %s and ends done with the fallback title', async (label, error) => {
		const fetchSpy = mockSiteverify(true);
		const id = `workflow-fallback-${label.split(' ')[0]}`;

		await using instance = await runLink(id, `https://example.com/${id}`, { readPage: { error } });

		expect(await stepResult(instance, STEP.fetchFallback)).toBe(`pages/${id}.html`);
		expect(await stepResult(instance, STEP.convertFallback)).toEqual({ title: FALLBACK_TITLE, text: 'fallback text' });
		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.title).toBe(FALLBACK_TITLE);
		expect(link?.screenshot_key).toBe(`screenshots/${id}.jpg`);
		expect(link?.error).toBeNull();
		expectOnlySiteverify(fetchSpy, 0);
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

describe('ProcessLink Workflow: screenshot failure', () => {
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
