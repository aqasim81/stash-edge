import { describe, expect, it } from 'vitest';
import { normaliseUrl } from '../src/url';

describe('normaliseUrl', () => {
	it('keeps https URLs', () => {
		expect(normaliseUrl('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
	});

	it('keeps http URLs', () => {
		expect(normaliseUrl('http://example.com/page')).toBe('http://example.com/page');
	});

	it('removes the #fragment', () => {
		expect(normaliseUrl('https://example.com/page#section-2')).toBe('https://example.com/page');
	});

	it('trims spaces', () => {
		expect(normaliseUrl('  https://example.com/page  ')).toBe('https://example.com/page');
	});

	it.each(['ftp://example.com/file', 'javascript:alert(1)', 'mailto:someone@example.com'])('rejects %s', (value) => {
		expect(normaliseUrl(value)).toBeNull();
	});

	it.each([undefined, null, 42, {}, ['https://example.com/'], ''])('rejects %j', (value) => {
		expect(normaliseUrl(value)).toBeNull();
	});

	it('rejects text that is not a URL', () => {
		expect(normaliseUrl('not a url')).toBeNull();
	});
});
