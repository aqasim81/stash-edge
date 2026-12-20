import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { fetchPage } from './fetch-page';
import { log } from './log';

/** The queue message and Workflow params for one saved link. */
export type LinkMessage = { linkId: string; url: string };

/** Workflow that processes one saved link: fetches its title and marks the row `done` or `failed`. */
export class ProcessLink extends WorkflowEntrypoint<Env, LinkMessage> {
	/** Runs the steps; any failure is caught and recorded, so the instance always ends `complete`. */
	async run(event: WorkflowEvent<LinkMessage>, step: WorkflowStep): Promise<void> {
		const { linkId, url } = event.payload;
		try {
			await step.do('mark processing', async () => {
				await this.env.DB.prepare("UPDATE links SET status = 'processing' WHERE id = ?").bind(linkId).run();
			});

			const title = await step.do(
				'fetch title',
				{ retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' }, timeout: '30 seconds' },
				() => fetchTitle(url),
			);

			await step.do('mark done', async () => {
				await this.env.DB.prepare("UPDATE links SET status = 'done', title = ? WHERE id = ?").bind(title, linkId).run();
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
}

/** Fetches the page (SSRF-checked, at most 512 KB) and returns its `<title>` (at most 200 chars) or null. */
export async function fetchTitle(url: string): Promise<string | null> {
	const html = await fetchPage(url);
	const match = html.match(/<title[^>]*>([^<]*)<\/title>/i);
	return match ? match[1].trim().slice(0, 200) : null;
}
