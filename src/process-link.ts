import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from 'cloudflare:workers';
import { readPage, takeScreenshot, type PageRead, type PageText } from './browser-run';
import { removeLinkObjects } from './link-objects';
import { log } from './log';
import { convertPage, fetchPageHtml } from './page-fallback';
import { assertPublicHost } from './resolve-host';
import { embed, embeddingText, indexLink, removeVector } from './search-index';
import { FALLBACK_MODEL, guardrailsCode, SUMMARY_MODEL, summarise, type SummaryModel } from './summary';
import type { LinkStatus } from './agent';
import { notifyOwner } from './live';
import { errorCode } from './error-code';
import { linkMetricsPoint, timed, type LinkMetrics } from './metrics';

/** The queue message for one saved link. */
export type LinkMessage = { linkId: string; url: string };

/** The Workflow params: the queue message and the link's position in its batch (`slot`, for Browser Run pacing). */
export type LinkParams = LinkMessage & { slot?: number };

/**
 * Seconds between the start of two links of one batch: each link makes two quick actions 10 s apart, and the Workers
 * Free plan allows 1 quick action per 10 s.
 */
export const BROWSER_SLOT_SECONDS = 30;

/** The pause between a link's two Browser Run quick actions (Workers Free plan: 1 quick action per 10 s). */
export const BROWSER_PACE = '10 seconds';

/** Browser Run steps: retries that wait out the Free plan's limit of 1 quick action per 10 s. */
const BROWSER_STEP: WorkflowStepConfig = {
	retries: { limit: 5, delay: '15 seconds', backoff: 'exponential' },
	timeout: '2 minutes',
};

/** DoH address checks before Browser Run. */
const DNS_STEP: WorkflowStepConfig = { retries: { limit: 3, delay: '2 seconds', backoff: 'exponential' }, timeout: '15 seconds' };

/** Fallback step that fetches the page from the site. */
const FETCH_STEP: WorkflowStepConfig = { retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' }, timeout: '30 seconds' };

/** Fallback step that converts the HTML with Workers AI. */
const CONVERT_STEP: WorkflowStepConfig = { retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' }, timeout: '1 minute' };

/**
 * Workers AI summary steps (through AI Gateway). The retries wait 30 s, then 60 s, so a 429 from the gateway's
 * 60-second rate-limit window is waited out instead of using up every attempt inside the same window. Permanent
 * Workers AI errors (3036, 5028, 5035) are thrown as `NonRetryableError` by `summarise` and skip the retries.
 */
const SUMMARY_STEP: WorkflowStepConfig = { retries: { limit: 2, delay: '30 seconds', backoff: 'exponential' }, timeout: '1 minute' };

/**
 * Embedding step (Workers AI through AI Gateway): waits 30 s, 60 s, then 120 s, like the summary steps, because it
 * shares the gateway's rate limit. Permanent Workers AI errors skip the retries (`embed` throws `NonRetryableError`).
 */
const EMBED_STEP: WorkflowStepConfig = { retries: { limit: 3, delay: '30 seconds', backoff: 'exponential' }, timeout: '1 minute' };

/** Vectorize upsert step. */
const INDEX_STEP: WorkflowStepConfig = { retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' }, timeout: '30 seconds' };

/** Steps that tell the owner's agent a link's new status (Durable Object RPC); a live update never fails a link. */
const NOTIFY_STEP: WorkflowStepConfig = { retries: { limit: 2, delay: '1 second', backoff: 'exponential' }, timeout: '10 seconds' };

/** The `record metrics` step (#10): one Analytics Engine write; a metrics failure never fails a link. */
const METRICS_STEP: WorkflowStepConfig = { retries: { limit: 2, delay: '1 second', backoff: 'exponential' }, timeout: '10 seconds' };

/** Steps that remove a failed link's R2 objects or its vector. */
const REMOVE_STEP: WorkflowStepConfig = { retries: { limit: 3, delay: '2 seconds', backoff: 'exponential' }, timeout: '30 seconds' };

/** Step times in ms of one link (#10), summed from the `ms` of the step results; a step that did not run counts 0. */
type Timings = { read: number; screenshot: number; summary: number; embed: number; index: number };

/** An error class name in front of a step error that reached the Workflow (`NonRetryableError: HTTP 404`). */
const ERROR_CLASS_PREFIX = /^[A-Z]\w*Error: /;

/** Adds the `ms` of a step result to `timings[key]`; a result without `ms` (cached before #10, or a mock) adds 0. */
function addTime(timings: Timings, key: keyof Timings, result: unknown): void {
	const ms = (result as { ms?: unknown } | null)?.ms;
	if (typeof ms === 'number' && Number.isFinite(ms)) timings[key] += ms;
}

/**
 * A step error from Browser Run itself (`browser_run_...`). A step error can reach the Workflow with its class name
 * in front (`NonRetryableError: browser_run_422: ...`), so that prefix is allowed.
 */
const BROWSER_RUN_FAILED = /^(?:\w+: )?browser_run_/;

/** Step body of the address checks: throws unless every address of the host is public, and returns the host. */
async function checkHost(host: string): Promise<string> {
	await assertPublicHost(host);
	return host;
}

/** Runs one removal step (`REMOVE_STEP`); a removal that still fails is only logged as `event`, never thrown. */
async function removeOrLog<T extends Rpc.Serializable<T>>(
	step: WorkflowStep,
	name: string,
	event: string,
	linkId: string,
	remove: () => Promise<T>,
): Promise<void> {
	try {
		await step.do(name, REMOVE_STEP, remove);
	} catch (e) {
		log('warn', event, { linkId, error: (e as Error).message });
	}
}

/**
 * Runs the `notify <status>` step (`NOTIFY_STEP`), which tells the owner's agent the link's new status; a notify that
 * still fails is only logged (`notify_failed`), never thrown. A replay gets the cached result and does not broadcast.
 */
async function notifyOrLog(step: WorkflowStep, env: Env, linkId: string, status: LinkStatus): Promise<void> {
	try {
		await step.do(`notify ${status}`, NOTIFY_STEP, () => notifyOwner(env.STASH_AGENT, linkId, status));
	} catch (e) {
		log('warn', 'notify_failed', { linkId, status, error: (e as Error).message });
	}
}

/**
 * Workflow that processes one saved link: checks the address, reads the page Markdown (Browser Run, or the fallback),
 * checks the final address, takes a screenshot of the final URL (saved to R2), summarises the page with Workers AI
 * through AI Gateway (a failed summary only leaves it empty), embeds title and summary and upserts the vector into
 * Vectorize, then marks the row `done` with its title, summary and screenshot key, or `failed` and removes its R2
 * objects and any vector it upserted. One outside service per step; every step can
 * repeat. Browser Run calls are paced for the Free plan's rate limit.
 */
export class ProcessLink extends WorkflowEntrypoint<Env, LinkParams> {
	/** Runs the steps; any failure is caught and recorded, so the instance ends `complete` unless `mark failed` fails. */
	async run(event: WorkflowEvent<LinkParams>, step: WorkflowStep): Promise<void> {
		const { linkId, url, slot = 0 } = event.payload;
		// Set once `index` returned (also from its cached result on replay): a failure after it removes the vector.
		let indexed = false;
		// Filled from step results, so cached results on replay give the same numbers (#10).
		const timings: Timings = { read: 0, screenshot: 0, summary: 0, embed: 0, index: 0 };
		try {
			const marked = await step.do('mark processing', async () => {
				const { meta } = await this.env.DB.prepare("UPDATE links SET status = 'processing' WHERE id = ?").bind(linkId).run();
				return { gone: meta.changes === 0 };
			});
			// No row with this id: the link was queued again under a new id (or removed), so this instance writes nothing.
			// `marked` is undefined in a result cached before this check; such an instance goes on as before.
			if (marked?.gone) {
				log('warn', 'link_gone', { linkId });
				return;
			}
			await notifyOrLog(step, this.env, linkId, 'processing');

			if (slot > 0) await step.sleep('wait for browser slot', slot * BROWSER_SLOT_SECONDS * 1000);
			const host = new URL(url).hostname;
			await step.do('check address', DNS_STEP, () => checkHost(host));
			const page = await this.readPageText(step, linkId, url, timings);
			const finalHost = new URL(page.finalUrl).hostname;
			if (finalHost !== host) await step.do('check final address', DNS_STEP, () => checkHost(finalHost));

			await step.sleep('pace browser run', BROWSER_PACE);
			// A result cached before #10 is the plain key string.
			const shot: { key: string; ms: number } | string = await step.do('screenshot', BROWSER_STEP, () =>
				timed(async () => ({ key: await takeScreenshot(this.env.BROWSER, this.env.SCREENSHOTS, linkId, page.finalUrl) })),
			);
			addTime(timings, 'screenshot', shot);
			const screenshotKey = typeof shot === 'string' ? shot : shot.key;

			const summary = await this.summariseLink(step, linkId, page, timings);

			// Embedding and index: a failure (after the retries) fails the link, because `done` includes the search index.
			const vector = await this.embedLink(step, linkId, page, summary, timings);
			const index = await step.do('index', INDEX_STEP, () => timed(() => indexLink(this.env.SEARCH_INDEX, linkId, vector)));
			addTime(timings, 'index', index);
			indexed = true;

			await step.do('mark done', async () => {
				await this.env.DB.prepare("UPDATE links SET status = 'done', title = ?, summary = ?, screenshot_key = ? WHERE id = ?")
					.bind(page.title, summary, screenshotKey, linkId)
					.run();
				log('info', 'link_done', { linkId });
			});
		} catch (e) {
			const error = (e as Error).message;
			await this.markFailed(step, linkId, error, indexed);
			const reason = errorCode(error.replace(ERROR_CLASS_PREFIX, '')) ?? 'processing_failed';
			await this.recordMetrics(step, event.timestamp, { linkId, status: 'failed', reason, source: 'workflow', ...timings });
			return;
		}
		// Outside the `try`: a failed live update or metrics write cannot mark a `done` link `failed`.
		await notifyOrLog(step, this.env, linkId, 'done');
		await this.recordMetrics(step, event.timestamp, { linkId, status: 'done', reason: '', source: 'workflow', ...timings });
	}

	/**
	 * The `record metrics` step (#10): adds the total time since the instance was created (wall time, with the sleeps)
	 * and writes the link's one data point. Returns `{ recorded }` with the AI latency; a write that still fails after
	 * its retries is only logged (`metrics_failed`), never thrown.
	 */
	private async recordMetrics(step: WorkflowStep, startedAt: Date, m: LinkMetrics & Timings): Promise<void> {
		try {
			await step.do('record metrics', METRICS_STEP, () => {
				const recorded = { ...m, total: Math.max(0, Date.now() - startedAt.getTime()) };
				this.env.METRICS.writeDataPoint(linkMetricsPoint(recorded));
				return Promise.resolve({ recorded: { ...recorded, ai: m.summary + m.embed } });
			});
		} catch (e) {
			log('warn', 'metrics_failed', { linkId: m.linkId, error: (e as Error).message });
		}
	}

	/**
	 * Embeds the link's title and summary (or excerpt). When Guardrails block that (2016/2017), a second step embeds the
	 * title alone, so the page is still findable by its title; a block there too, or any other `embed` error, is thrown
	 * and fails the link.
	 */
	private async embedLink(step: WorkflowStep, linkId: string, page: PageText, summary: string | null, timings: Timings): Promise<number[]> {
		const embedStep = async (name: string, text: string) => {
			const result = await step.do(name, EMBED_STEP, () =>
				timed(async () => ({ vector: await embed(this.env.AI, this.env.AI_GATEWAY, text, { linkId, kind: 'link' }) })),
			);
			addTime(timings, 'embed', result);
			return result;
		};
		try {
			return (await embedStep('embed', embeddingText(page.title, summary, page.text))).vector;
		} catch (e) {
			const code = guardrailsCode((e as Error).message);
			if (code === null) throw e;
			log('warn', 'embed_blocked', { linkId, code });
			return (await embedStep('embed (title only)', embeddingText(page.title, null, ''))).vector;
		}
	}

	/**
	 * Summarises the page with the main model through AI Gateway; when that step fails after its retries, or its answer
	 * is empty (a reasoning model can use up its token budget), with the fallback model. When both fail, logs
	 * `summary_failed` and returns `null`: a summary never fails the link. Steps return an object, never a bare `null`,
	 * so a cached or mocked result is always explicit.
	 */
	private async summariseLink(step: WorkflowStep, linkId: string, page: PageText, timings: Timings): Promise<string | null> {
		const gateway = this.env.AI_GATEWAY;
		const input: PageText = { title: page.title, text: page.text };
		const summaryStep = async (name: string, model: SummaryModel) => {
			const result = await step.do(name, SUMMARY_STEP, () =>
				timed(async () => ({ summary: await summarise(this.env.AI, model, gateway, linkId, input) })),
			);
			addTime(timings, 'summary', result);
			return result.summary;
		};
		let reason = 'summary_empty';
		try {
			const main = await summaryStep('summarise', SUMMARY_MODEL);
			if (main !== null) return main;
		} catch (e) {
			reason = (e as Error).message;
		}
		log('warn', 'summary_fallback', { linkId, gateway, reason });
		try {
			return await summaryStep('summarise (fallback)', FALLBACK_MODEL);
		} catch (e2) {
			log('warn', 'summary_failed', { linkId, gateway, error: (e2 as Error).message });
			return null;
		}
	}

	/**
	 * Marks the link `failed` with the error, then removes its R2 objects and, when it was `indexed`, its vector, also
	 * when marking failed threw; a removal that still fails is only logged.
	 */
	private async markFailed(step: WorkflowStep, linkId: string, error: string, indexed: boolean): Promise<void> {
		try {
			await step.do(
				'mark failed',
				{ retries: { limit: 5, delay: '2 seconds', backoff: 'exponential' }, timeout: '30 seconds' },
				async () => {
					await this.env.DB.prepare("UPDATE links SET status = 'failed', error = ? WHERE id = ?").bind(error, linkId).run();
					log('warn', 'link_failed', { linkId, error });
				},
			);
		} finally {
			await notifyOrLog(step, this.env, linkId, 'failed');
			await removeOrLog(step, 'remove objects', 'objects_not_removed', linkId, () => removeLinkObjects(this.env.SCREENSHOTS, linkId));
			if (indexed) {
				await removeOrLog(step, 'remove vector', 'vector_not_removed', linkId, () => removeVector(this.env.SEARCH_INDEX, linkId));
			}
		}
	}

	/**
	 * Reads the page with Browser Run. When Browser Run itself failed (message `browser_run_...`), the fallback fetches
	 * the HTML and converts it with Workers AI; any other failure (a 4xx from the site, a blocked address) is thrown.
	 * Returns the title, excerpt and the page's final URL. A step result cached by the version before #29 (no
	 * `finalUrl`; a plain HTML key) is still accepted on replay, with the first URL as the final URL.
	 */
	private async readPageText(step: WorkflowStep, linkId: string, url: string, timings: Timings): Promise<PageRead> {
		try {
			const read: PageText & { finalUrl?: string } = await step.do('read page', BROWSER_STEP, () =>
				timed(() => readPage(this.env.BROWSER, this.env.SCREENSHOTS, linkId, url)),
			);
			addTime(timings, 'read', read);
			return { title: read.title, text: read.text, finalUrl: read.finalUrl ?? url };
		} catch (e) {
			const reason = (e as Error).message;
			if (!BROWSER_RUN_FAILED.test(reason)) throw e;
			const result: { key: string; finalUrl: string } | string = await step.do('fetch page (fallback)', FETCH_STEP, async () => {
				log('warn', 'page_fallback', { linkId, reason });
				return timed(() => fetchPageHtml(this.env.SCREENSHOTS, linkId, url));
			});
			addTime(timings, 'read', result);
			const fetched = typeof result === 'string' ? { key: result, finalUrl: url } : result;
			const text = await step.do('convert page (fallback)', CONVERT_STEP, () =>
				timed(() => convertPage(this.env.AI, this.env.SCREENSHOTS, linkId, fetched.key)),
			);
			addTime(timings, 'read', text);
			return { title: text.title, text: text.text, finalUrl: fetched.finalUrl };
		}
	}
}
