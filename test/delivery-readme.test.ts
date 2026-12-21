import { describe, expect, it } from 'vitest';
import readme from '../README.md?raw';

/** Returns the text of the `## <title>` section (up to the next `## ` heading), or '' if there is none. */
function section(text: string, title: string): string {
	const lines = text.split('\n');
	const start = lines.findIndex((l) => new RegExp(`^##\\s+${title}\\b`).test(l));
	if (start === -1) return '';
	let end = start + 1;
	while (end < lines.length && !/^##\s/.test(lines[end])) end++;
	return lines.slice(start, end).join('\n');
}

describe('README: live URL, deploy and previews', () => {
	it('names the live URL https://stash-edge.aqasim81.workers.dev', () => {
		expect(readme).toContain('https://stash-edge.aqasim81.workers.dev');
	});

	it('has a ## Deploy section that names --env production', () => {
		const deploy = section(readme, 'Deploy');
		expect(deploy, 'no ## Deploy heading').not.toBe('');
		expect(deploy).toContain('--env production');
	});

	it('has a ## Previews section that names pr-<n>', () => {
		const previews = section(readme, 'Previews');
		expect(previews, 'no ## Previews heading').not.toBe('');
		expect(previews).toContain('pr-<n>');
	});
});

describe('README: summary evaluation report (#7)', () => {
	it('links docs/eval-report.md with a Markdown link', () => {
		expect(readme).toMatch(/\]\((?:\.\/)?docs\/eval-report\.md\)/);
	});
});

describe('README: how to connect an MCP client (#9)', () => {
	const connect = section(readme, 'Connect an MCP client');

	it('has a ## Connect an MCP client section', () => {
		expect(connect, 'no ## Connect an MCP client heading').not.toBe('');
	});

	it('names the /mcp URL of the live Worker', () => {
		expect(connect).toContain('https://stash-edge.aqasim81.workers.dev/mcp');
	});

	it('shows how to add it to Claude Code with claude mcp add --transport http', () => {
		expect(connect).toContain('claude mcp add --transport http');
	});

	it.each(['search_links', 'get_link', 'save_link'])('names the tool %s', (tool) => {
		expect(connect).toContain(tool);
	});

	it('gives an example prompt that talks to "my stash"', () => {
		expect(connect).toMatch(/["“][^"”\n]*my stash[^"”\n]*["”]/i);
	});

	it('says sign-in uses the owner password', () => {
		expect(connect).toMatch(/password/i);
	});
});
