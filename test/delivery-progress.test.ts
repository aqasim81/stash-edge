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

describe('PROGRESS.md: the demo step "Search in plain words" (#6)', () => {
	it('the Demo script has a search line naming /api/search or Search, together with KV', () => {
		const demo = section(progress, 'Demo script (fill in as milestones land)');
		expect(demo, 'no ## Demo script heading').not.toBe('');
		const lines = demo.split('\n').filter((l) => (l.includes('/api/search') || l.includes('Search')) && l.includes('KV'));
		expect(lines.length).toBeGreaterThan(0);
	});
});
