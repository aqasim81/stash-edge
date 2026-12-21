/**
 * Guards the fu10 decision in PROGRESS.md (#44): no stats panel on the page. `/api/stats` stays an operations
 * endpoint, so no page file may call it. Searching for `api/stats` also catches `/api/stats` and relative URLs.
 */
import { describe, expect, it } from 'vitest';
import appJs from '../public/app.js?raw';
import botCheckJs from '../public/bot-check.js?raw';
import chatViewJs from '../public/chat-view.js?raw';
import indexHtml from '../public/index.html?raw';
import linkViewJs from '../public/link-view.js?raw';
import liveJs from '../public/live.js?raw';
import replyJs from '../public/reply.js?raw';
import searchViewJs from '../public/search-view.js?raw';

const pageFiles: [string, string][] = [
	['index.html', indexHtml],
	['app.js', appJs],
	['bot-check.js', botCheckJs],
	['chat-view.js', chatViewJs],
	['link-view.js', linkViewJs],
	['live.js', liveJs],
	['reply.js', replyJs],
	['search-view.js', searchViewJs],
];

describe('no stats panel on the page (fu10, #44)', () => {
	it.each(pageFiles)('public/%s does not call api/stats', (_name, text) => {
		expect(text.length).toBeGreaterThan(0);
		expect(text).not.toContain('api/stats');
	});
});
