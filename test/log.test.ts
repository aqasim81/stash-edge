import { afterEach, describe, expect, it, vi } from 'vitest';
import { log } from '../src/log';
import { mockFetch, spyOnConsole } from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

describe('log()', () => {
	it('writes one console.log line that parses to { level, event, ...fields } for info', () => {
		const fetchSpy = mockFetch();
		const spies = spyOnConsole();

		log('info', 'x', { a: 1 });

		expect(spies.log).toHaveBeenCalledTimes(1);
		const [line] = spies.log.mock.calls[0];
		expect(typeof line).toBe('string');
		expect(JSON.parse(line as string)).toEqual({ level: 'info', event: 'x', a: 1 });
		expect(spies.warn).not.toHaveBeenCalled();
		expect(spies.error).not.toHaveBeenCalled();
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it.each([
		['warn', 'warn'],
		['error', 'error'],
	] as const)('writes level %s with console.%s only', (level, method) => {
		const spies = spyOnConsole();

		log(level, 'something_happened', { linkId: 'abc', count: 2, ok: false, note: null });

		expect(spies[method]).toHaveBeenCalledTimes(1);
		expect(JSON.parse(spies[method].mock.calls[0][0] as string)).toEqual({
			level,
			event: 'something_happened',
			linkId: 'abc',
			count: 2,
			ok: false,
			note: null,
		});
		expect(spies.log).not.toHaveBeenCalled();
		const other = method === 'warn' ? spies.error : spies.warn;
		expect(other).not.toHaveBeenCalled();
	});

	it('writes just level and event when there are no fields', () => {
		const spies = spyOnConsole();

		log('info', 'bare');

		expect(JSON.parse(spies.log.mock.calls[0][0] as string)).toEqual({ level: 'info', event: 'bare' });
	});
});
