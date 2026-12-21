import { describe, expect, it } from 'vitest';
import progress from '../PROGRESS.md?raw';

/** Returns the text of the `## <title>` section (up to the next `## ` heading), or '' if there is none. */
function section(text: string, title: string): string {
	const lines = text.split('\n');
	const start = lines.findIndex((l) => l.trim() === `## ${title}`);
	if (start === -1) return '';
	let end = start + 1;
	while (end < lines.length && !/^##\s/.test(lines[end])) end++;
	return lines.slice(start, end).join('\n');
}

describe('PROGRESS.md: the decision that a failed screenshot fails the link (#29)', () => {
	it('the Decisions log has a line with #29, screenshot and failed', () => {
		const decisions = section(progress, 'Decisions log');
		expect(decisions, 'no ## Decisions log heading').not.toBe('');
		const lines = decisions.split('\n').filter((l) => l.includes('#29') && l.includes('screenshot') && l.includes('failed'));
		expect(lines.length).toBeGreaterThan(0);
	});
});

describe('PROGRESS.md: the staging reset (#26)', () => {
	const commands = section(progress, 'Commands for Ahmad');
	const resetLines = commands.split('\n').filter((l) => l.includes('Staging reset'));

	it('Commands for Ahmad has one line with Staging reset', () => {
		expect(commands, 'no ## Commands for Ahmad heading').not.toBe('');
		expect(resetLines.length).toBe(1);
	});

	it('the line lists the tables, drops them with d1_migrations and applies the staging migrations', () => {
		const line = resetLines[0] ?? '';
		expect(line).toContain('sqlite_master');
		expect(line).toContain('DROP TABLE');
		expect(line).toContain('d1_migrations');
		expect(line).toContain('migrations apply my-stash-staging --remote --env staging');
	});

	it('the line never names the production environment or database', () => {
		const line = resetLines[0] ?? '';
		expect(line).not.toBe('');
		expect(line).not.toContain('--env production');
		expect(line).not.toContain('my-stash ');
	});
});

describe('PROGRESS.md: the demo step "open AI Gateway logs and costs" (#5)', () => {
	it('the Demo script has a line with AI Gateway, logs and cost', () => {
		const demo = section(progress, 'Demo script (fill in as milestones land)');
		expect(demo, 'no ## Demo script heading').not.toBe('');
		const lines = demo.split('\n').filter((l) => l.includes('AI Gateway') && l.includes('logs') && l.includes('cost'));
		expect(lines.length).toBeGreaterThan(0);
	});

	it('that line also names the gateway `stash` (#32)', () => {
		const demo = section(progress, 'Demo script (fill in as milestones land)');
		const lines = demo
			.split('\n')
			.filter((l) => l.includes('AI Gateway') && l.includes('logs') && l.includes('cost') && l.includes('`stash`'));
		expect(lines.length).toBeGreaterThan(0);
	});
});

describe('PROGRESS.md: the summary fallback stays a Workflow step until a dynamic route is tried (#32)', () => {
	it('the Decisions log has a line with #32 and dynamic route', () => {
		const decisions = section(progress, 'Decisions log');
		expect(decisions, 'no ## Decisions log heading').not.toBe('');
		const lines = decisions.split('\n').filter((l) => l.includes('#32') && l.includes('dynamic route'));
		expect(lines.length).toBeGreaterThan(0);
	});

	it('Commands for Ahmad has a line with fu5 (#32) and dynamic/summary', () => {
		const commands = section(progress, 'Commands for Ahmad');
		expect(commands, 'no ## Commands for Ahmad heading').not.toBe('');
		const lines = commands.split('\n').filter((l) => l.includes('fu5 (#32)') && l.includes('dynamic/summary'));
		expect(lines.length).toBeGreaterThan(0);
	});
});

/** Returns the text of the `### <prefix>...` subsection (up to the next `##` or `###` heading), or '' if there is none. */
function subsection(text: string, prefix: string): string {
	const lines = text.split('\n');
	const start = lines.findIndex((l) => l.startsWith(`### ${prefix}`));
	if (start === -1) return '';
	let end = start + 1;
	while (end < lines.length && !/^#{2,3}\s/.test(lines[end])) end++;
	return lines.slice(start, end).join('\n');
}

/** Splits a section into its list items: a `- ` line and its indented continuation lines, joined by spaces. */
function items(text: string): string[] {
	const out: string[] = [];
	for (const line of text.split('\n')) {
		if (line.startsWith('- ')) out.push(line);
		else if (/^\s+\S/.test(line) && out.length > 0) out[out.length - 1] += ` ${line.trim()}`;
	}
	return out;
}

describe('PROGRESS.md: the decisions of fu6 (#35)', () => {
	const decisions = items(section(progress, 'Decisions log')).filter((item) => item.includes('#35'));

	it.each([
		['the search rate limit (SEARCH_LIMITER, 429)', ['SEARCH_LIMITER', '429']],
		['a failed embed or index still fails the link', ['embed', 'failed']],
		['re-index through POST /api/reindex', ['/api/reindex']],
		['orphan vectors removed, search asks for 20', ['orphan', '20']],
		['the token budget of 500', ['token', '500']],
		['the 10 s search timeout', ['timeout', '10 s']],
		['no_ai_gateway as a NonRetryableError', ['no_ai_gateway', 'NonRetryableError']],
	])('the Decisions log has an item with #35 on %s', (_label, words) => {
		expect(decisions.length, 'no Decisions log item with #35').toBeGreaterThan(0);
		const matching = decisions.filter((item) => words.every((word) => item.includes(word)));
		expect(matching.length, `no #35 item with ${words.join(' and ')}`).toBeGreaterThan(0);
	});
});

describe('PROGRESS.md: the fu6 paragraph under "9. Vectorize + KV" (#35)', () => {
	const nine = subsection(progress, '9. Vectorize + KV');

	it('the subsection names fu6 (#35)', () => {
		expect(nine, 'no ### 9. Vectorize + KV heading').not.toBe('');
		expect(nine).toContain('fu6 (#35)');
	});

	it('has the note for issue 18: the k6 search script warms the cache and expects 429 on misses', () => {
		const note = items(nine).filter((item) => item.includes('k6') && item.includes('429') && item.includes('18'));
		expect(note.length, 'no item with k6, 429 and 18').toBeGreaterThan(0);
		expect(note[0]).toMatch(/warm/i);
		expect(note[0]).toContain('http_req_failed');
	});
});

describe('PROGRESS.md: Commands for Ahmad for fu6 (#35)', () => {
	const commands = section(progress, 'Commands for Ahmad');

	it('has a fu6 (#35) row that calls POST /api/reindex', () => {
		const lines = commands.split('\n').filter((l) => l.includes('fu6 (#35)') && l.includes('/api/reindex'));
		expect(lines.length).toBeGreaterThan(0);
	});

	it('has a fu6 (#35) row for the search limit (429)', () => {
		const lines = commands.split('\n').filter((l) => l.includes('fu6 (#35)') && l.includes('429'));
		expect(lines.length).toBeGreaterThan(0);
	});
});

describe('PROGRESS.md: StashAgent, the live feed and the chat (#8)', () => {
	const demo = section(progress, 'Demo script (fill in as milestones land)');

	it('the Demo script has a live-feed step (/api/live or the word live)', () => {
		expect(demo, 'no ## Demo script heading').not.toBe('');
		const lines = demo.split('\n').filter((l) => l.includes('/api/live') || /\blive\b/i.test(l.replace(/https?:\/\/\S+/g, '')));
		expect(lines.length).toBeGreaterThan(0);
	});

	it('the Demo script has a chat step with "Ask"', () => {
		const lines = demo.split('\n').filter((l) => l.includes('Ask'));
		expect(lines.length).toBeGreaterThan(0);
	});

	it('has a "### 10+14. StashAgent" subsection', () => {
		expect(subsection(progress, '10+14. StashAgent'), 'no ### 10+14. StashAgent heading').not.toBe('');
	});

	it('the Decisions log has an item with #8 and StashAgent', () => {
		const decisions = items(section(progress, 'Decisions log')).filter((item) => item.includes('#8') && item.includes('StashAgent'));
		expect(decisions.length).toBeGreaterThan(0);
	});
});

describe('PROGRESS.md: the demo step "Search in plain words" (#6)', () => {
	it('the Demo script has a search line naming /api/search or Search, together with KV', () => {
		const demo = section(progress, 'Demo script (fill in as milestones land)');
		expect(demo, 'no ## Demo script heading').not.toBe('');
		const lines = demo.split('\n').filter((l) => (l.includes('/api/search') || l.includes('Search')) && l.includes('KV'));
		expect(lines.length).toBeGreaterThan(0);
	});
});

describe('PROGRESS.md: the preview live-feed limit and the P1 check of fu8 (#38)', () => {
	it('the Decisions log has an item with #38 and preview', () => {
		const decisions = items(section(progress, 'Decisions log')).filter((item) => item.includes('#38') && item.includes('preview'));
		expect(decisions.length, 'no Decisions log item with #38 and preview').toBeGreaterThan(0);
	});

	it('the "10+14. StashAgent" subsection has a fu8 (#38) paragraph naming queued and preview', () => {
		const agent = subsection(progress, '10+14. StashAgent');
		expect(agent, 'no ### 10+14. StashAgent heading').not.toBe('');
		const paragraphs = agent.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, ' '));
		const fu8 = paragraphs.filter((p) => p.includes('fu8 (#38)') && p.includes('queued') && p.includes('preview'));
		expect(fu8.length, 'no fu8 (#38) paragraph with queued and preview').toBeGreaterThan(0);
	});

	it('Commands for Ahmad has a fu8 (#38) row naming P1', () => {
		const commands = section(progress, 'Commands for Ahmad');
		expect(commands, 'no ## Commands for Ahmad heading').not.toBe('');
		const lines = commands.split('\n').filter((l) => l.includes('fu8 (#38)') && l.includes('P1'));
		expect(lines.length).toBeGreaterThan(0);
	});

	it('Commands for Ahmad has a fu8 (#38) row naming preview', () => {
		const commands = section(progress, 'Commands for Ahmad');
		const lines = commands.split('\n').filter((l) => l.includes('fu8 (#38)') && l.includes('preview'));
		expect(lines.length).toBeGreaterThan(0);
	});
});

describe('PROGRESS.md: the remote MCP server (#9)', () => {
	it('the Demo script has an MCP step naming /mcp', () => {
		const demo = section(progress, 'Demo script (fill in as milestones land)');
		expect(demo, 'no ## Demo script heading').not.toBe('');
		const lines = demo.split('\n').filter((l) => l.includes('/mcp'));
		expect(lines.length).toBeGreaterThan(0);
	});
});

describe('PROGRESS.md: the follow-ups of #9 (fu9, #41)', () => {
	it('the Decisions log has an item with #41 and trusted-device', () => {
		const decisions = items(section(progress, 'Decisions log')).filter((item) => item.includes('#41') && item.includes('trusted-device'));
		expect(decisions.length, 'no Decisions log item with #41 and trusted-device').toBeGreaterThan(0);
	});

	it('the "14b. Remote MCP server" subsection has a fu9 (#41) paragraph', () => {
		const mcp = subsection(progress, '14b. Remote MCP server');
		expect(mcp, 'no ### 14b. Remote MCP server heading').not.toBe('');
		expect(mcp).toContain('fu9 (#41)');
	});

	it('Commands for Ahmad has a fu9 (#41) row', () => {
		const commands = section(progress, 'Commands for Ahmad');
		expect(commands, 'no ## Commands for Ahmad heading').not.toBe('');
		const lines = commands.split('\n').filter((l) => l.includes('fu9 (#41)'));
		expect(lines.length).toBeGreaterThan(0);
	});
});
