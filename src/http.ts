/** Returns a JSON response with the given status and extra headers. */
export const json = (data: unknown, status = 200, headers: Record<string, string> = {}): Response =>
	new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });

/** Returns a 404 `{ error: 'not_found' }`. */
export const notFound = () => json({ error: 'not_found' }, 404);

/** Returns a 400 with an error code and an optional detail. */
export const badRequest = (error: string, detail?: string) => json(detail ? { error, detail } : { error }, 400);
