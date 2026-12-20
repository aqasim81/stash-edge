import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';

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
				async () => fetchTitle(url),
			);

			await step.do('mark done', async () => {
				await this.env.DB.prepare("UPDATE links SET status = 'done', title = ? WHERE id = ?").bind(title, linkId).run();
			});
		} catch (e) {
			await step.do('mark failed', async () => {
				await this.env.DB.prepare("UPDATE links SET status = 'failed', error = ? WHERE id = ?")
					.bind((e as Error).message, linkId)
					.run();
			});
		}
	}
}

/** Fetches the page and returns its `<title>` (at most 200 chars) or null; a 4xx is not retried. */
async function fetchTitle(url: string): Promise<string | null> {
	const res = await fetch(url, { headers: { 'user-agent': 'StashBot/1.0' } });
	if (res.status >= 400 && res.status < 500) throw new NonRetryableError(`HTTP ${res.status}`);
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	const html = await res.text();
	const match = html.match(/<title[^>]*>([^<]*)<\/title>/i);
	return match ? match[1].trim().slice(0, 200) : null;
}
