/** A stored error that starts with a snake_case code (at least one `_`, at most 40 characters), then `:` or the end. */
const ERROR_CODE = /^([a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?::|$)/;

/**
 * The short reason code of a stored error text (MCP `get_link` and the metrics): `null` stays `null`, a leading
 * snake_case code is kept, `HTTP 404` becomes `http_404`, anything else is `processing_failed`. The full text stays
 * in D1 and on the owner's page.
 */
export function errorCode(error: string | null): string | null {
	if (error === null) return null;
	const code = ERROR_CODE.exec(error)?.[1];
	if (code && code.length <= 40) return code;
	const http = /^HTTP (\d{3})$/.exec(error);
	return http ? `http_${http[1]}` : 'processing_failed';
}
