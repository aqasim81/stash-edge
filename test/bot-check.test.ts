import { describe, expect, it } from 'vitest';
import { BOT_CHECK_NOT_LOADED, readBotToken, resetBotCheck } from '../public/bot-check.js';

describe('BOT_CHECK_NOT_LOADED', () => {
	it('is the clear message, mentions the bot check and is not the network error message', () => {
		expect(BOT_CHECK_NOT_LOADED).toBe('The bot check did not load. Reload the page and try again.');
		expect(BOT_CHECK_NOT_LOADED.toLowerCase()).toContain('bot check');
		expect(BOT_CHECK_NOT_LOADED).not.toBe('Could not reach the server.');
	});
});

describe('readBotToken() (save form)', () => {
	it.each([
		['the Turnstile global is missing (script did not load)', undefined],
		['the global has no getResponse', {}],
		[
			'getResponse throws',
			{
				getResponse() {
					throw new Error('x');
				},
			},
		],
	])('gives ok: false and the bot-check message when %s', (_name, ts) => {
		const result = readBotToken(ts);

		expect(result).toEqual({ ok: false, message: BOT_CHECK_NOT_LOADED });
		if (result.ok) throw new Error('expected ok: false');
		expect(result.message).not.toBe('Could not reach the server.');
	});

	it('returns the token when Turnstile is loaded', () => {
		expect(readBotToken({ getResponse: () => 'tok' })).toEqual({ ok: true, token: 'tok' });
	});
});

describe('resetBotCheck()', () => {
	it('does not throw when the Turnstile global is missing', () => {
		expect(() => resetBotCheck(undefined)).not.toThrow();
	});

	it('does not throw when reset() throws', () => {
		expect(() =>
			resetBotCheck({
				reset() {
					throw new Error('x');
				},
			}),
		).not.toThrow();
	});

	it('calls reset() when it exists', () => {
		let calls = 0;
		resetBotCheck({
			reset() {
				calls++;
			},
		});
		expect(calls).toBe(1);
	});
});
