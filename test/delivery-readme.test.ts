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
