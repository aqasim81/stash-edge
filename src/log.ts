/** Severity of a log line; picks `console.log`, `console.warn` or `console.error`. */
export type LogLevel = 'info' | 'warn' | 'error';

/** Fields of a log line: primitives only, so `env`, a binding or a whole object cannot be logged. */
export type LogFields = Record<string, string | number | boolean | null>;

/**
 * Writes one structured JSON line (`{ level, event, ...fields }`) that Workers Logs indexes.
 * Never pass secrets, tokens or `env`.
 */
export function log(level: LogLevel, event: string, fields: LogFields = {}): void {
	const line = JSON.stringify({ level, event, ...fields });
	if (level === 'error') console.error(line);
	else if (level === 'warn') console.warn(line);
	else console.log(line);
}
