export const json = (data: unknown, status = 200, headers: Record<string, string> = {}): Response =>
	new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });

export const notFound = () => json({ error: 'not_found' }, 404);

export const badRequest = (error: string, detail?: string) => json(detail ? { error, detail } : { error }, 400);
