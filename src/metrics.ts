import { log } from './log';

/**
 * What one link that ended (`done` or `failed`) reports (#10). Times are milliseconds; a time that is not given (a
 * step that did not run, or a link that failed before any Workflow) counts 0.
 */
export type LinkMetrics = {
	linkId: string;
	status: 'done' | 'failed';
	/** The failure reason code (`errorCode` of the stored error); `''` when done. */
	reason: string;
	/** Where the point was written: the Workflow, a save whose queue send failed, or the last failed delivery. */
	source: 'workflow' | 'save' | 'queue';
	total?: number;
	read?: number;
	screenshot?: number;
	summary?: number;
	embed?: number;
	index?: number;
};

/**
 * The Analytics Engine data point of one link. Columns have no names, so the order is fixed:
 * `index1` = `link`; blobs = status, reason, link id, source; doubles = total, read page, screenshot, summary,
 * embed, index, AI latency (summary + embed).
 */
export function linkMetricsPoint(m: LinkMetrics): AnalyticsEngineDataPoint {
	const summary = m.summary ?? 0;
	const embed = m.embed ?? 0;
	return {
		indexes: ['link'],
		blobs: [m.status, m.reason, m.linkId, m.source],
		doubles: [m.total ?? 0, m.read ?? 0, m.screenshot ?? 0, summary, embed, m.index ?? 0, summary + embed],
	};
}

/** Writes the link's data point; an error (or a missing binding) is logged as `metrics_failed`, never thrown. */
export function writeLinkMetrics(dataset: AnalyticsEngineDataset, m: LinkMetrics): void {
	try {
		dataset.writeDataPoint(linkMetricsPoint(m));
	} catch (err) {
		log('error', 'metrics_failed', { linkId: m.linkId, message: err instanceof Error ? err.message : String(err) });
	}
}

/** For request and queue handlers: writes the link's data point inside `ctx.waitUntil()` (PRD 6.7). */
export function recordLater(ctx: ExecutionContext, dataset: AnalyticsEngineDataset, m: LinkMetrics): void {
	ctx.waitUntil(Promise.resolve().then(() => writeLinkMetrics(dataset, m)));
}

/** Runs `fn` and returns its object result with `ms`, the elapsed time; used inside Workflow step bodies. */
export async function timed<T extends object>(fn: () => Promise<T>): Promise<T & { ms: number }> {
	const start = Date.now();
	const result = await fn();
	return { ...result, ms: Date.now() - start };
}
