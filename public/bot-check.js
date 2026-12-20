/** Shown when the Turnstile script did not load, so there is no bot check to send. */
export const BOT_CHECK_NOT_LOADED = 'The bot check did not load. Reload the page and try again.';

/**
 * Reads the Turnstile token without throwing. Pass `globalThis.turnstile`, which is `undefined` when the script did
 * not load; then, or when `getResponse` is missing or throws, the result is `ok: false` with a message to show.
 * @param {{ getResponse?: () => string | undefined } | undefined} ts
 * @returns {{ ok: true, token: string | undefined } | { ok: false, message: string }}
 */
export function readBotToken(ts) {
	if (typeof ts?.getResponse !== 'function') return { ok: false, message: BOT_CHECK_NOT_LOADED };
	try {
		return { ok: true, token: ts.getResponse() };
	} catch {
		return { ok: false, message: BOT_CHECK_NOT_LOADED };
	}
}

/**
 * Resets the Turnstile widget for the next save, if it loaded; never throws.
 * @param {{ reset?: () => void } | undefined} ts
 */
export function resetBotCheck(ts) {
	try {
		ts?.reset?.();
	} catch {
		// Nothing to reset; the next save shows the bot check message.
	}
}
