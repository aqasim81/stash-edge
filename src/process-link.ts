import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from 'cloudflare:workers';
import { readPage, takeScreenshot, type PageText } from './browser-run';
import { log } from './log';
import { convertPage, fetchPageHtml } from './page-fallback';

/** The queue message and Workflow params for one saved link. */
export type LinkMessage = { linkId: string; url: string };

/** Browser Run steps: retries that wait out the Free plan's limit of 1 quick action per 10 s. */
const BROWSER_STEP: WorkflowStepConfig = {
	retries: { limit: 5, delay: '15 seconds', backoff: 'exponential' },
	timeout: '2 minutes',
};

/** Fallback step that fetches the page from the site. */
const FETCH_STEP: WorkflowStepConfig = { retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' }, timeout: '30 seconds' };

/** Fallback step that converts the HTML with Workers AI. */
const CONVERT_STEP: WorkflowStepConfig = { retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' }, timeout: '1 minute' };

/**
 * A step error from Browser Run itself (`browser_run_...`). A step error can reach the Workflow with its class name
 * in front (`NonRetryableError: browser_run_422: ...`), so that prefix is allowed.
 */
const BROWSER_RUN_FAILED = /^(?:\w+: )?browser_run_/;

/**
 * Workflow that processes one saved link: screenshot and page Markdown (Browser Run, saved to R2), then marks the
 * row `done` with its title and screenshot key, or `failed`. One outside service per step; every step can repeat.
 */
export class ProcessLink extends WorkflowEntrypoint<Env, LinkMessage> {
	/** Runs the steps; any failure is caught and recorded, so the instance always ends `complete`. */
	async run(event: WorkflowEvent<LinkMessage>, step: WorkflowStep): Promise<void> {
		const { linkId, url } = event.payload;
		try {
			await step.do('mark processing', async () => {
				await this.env.DB.prepare("UPDATE links SET status = 'processing' WHERE id = ?").bind(linkId).run();
			});

			const screenshotKey = await step.do('screenshot', BROWSER_STEP, () =>
				takeScreenshot(this.env.BROWSER, this.env.SCREENSHOTS, linkId, url),
			);
			const page = await this.readPageText(step, linkId, url);

			await step.do('mark done', async () => {
				await this.env.DB.prepare("UPDATE links SET status = 'done', title = ?, screenshot_key = ? WHERE id = ?")
					.bind(page.title, screenshotKey, linkId)
					.run();
				log('info', 'link_done', { linkId });
			});
		} catch (e) {
			const error = (e as Error).message;
			await step.do(
				'mark failed',
				{ retries: { limit: 5, delay: '2 seconds', backoff: 'exponential' }, timeout: '30 seconds' },
				async () => {
					await this.env.DB.prepare("UPDATE links SET status = 'failed', error = ? WHERE id = ?").bind(error, linkId).run();
					log('warn', 'link_failed', { linkId, error });
				},
			);
		}
	}

	/**
	 * Reads the page with Browser Run. When Browser Run itself failed (message `browser_run_...`), the fallback fetches
	 * the HTML and converts it with Workers AI; any other failure (a 4xx from the site, a blocked address) is thrown.
	 */
	private async readPageText(step: WorkflowStep, linkId: string, url: string): Promise<PageText> {
		try {
			return await step.do('read page', BROWSER_STEP, () => readPage(this.env.BROWSER, this.env.SCREENSHOTS, linkId, url));
		} catch (e) {
			const reason = (e as Error).message;
			if (!BROWSER_RUN_FAILED.test(reason)) throw e;
			const htmlKey = await step.do('fetch page (fallback)', FETCH_STEP, async () => {
				log('warn', 'page_fallback', { linkId, reason });
				return fetchPageHtml(this.env.SCREENSHOTS, linkId, url);
			});
			return step.do('convert page (fallback)', CONVERT_STEP, () => convertPage(this.env.AI, this.env.SCREENSHOTS, linkId, htmlKey));
		}
	}
}
