/** Access to `/private/visits/` (ADR 0045): HTTP Basic, any user name, the password of the Worker's secret. */
export const PRIVATE_HEADERS = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' };

/** The answer to a request that may not read the page, or null when it may. */
export async function refuse(request: Request, password: string | undefined, headers: Record<string, string> = {}): Promise<Response | null> {
	const answer = (status: number, more: Record<string, string> = {}) => new Response(null, { status, headers: { ...headers, ...PRIVATE_HEADERS, ...more } });
	if (!password) return answer(404);
	const given = passwordOf(request.headers.get('Authorization'));
	if (given === null || !(await same(given, password))) return answer(401, { 'WWW-Authenticate': 'Basic realm="Private", charset="UTF-8"' });
	return request.method === 'GET' || request.method === 'HEAD' ? null : answer(405, { Allow: 'GET, HEAD' });
}

function passwordOf(authorization: string | null): string | null {
	const encoded = authorization?.match(/^Basic +([\w+/]+=*)$/i)?.[1];
	if (!encoded) return null;
	try {
		const pair = new TextDecoder().decode(Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0)));
		const colon = pair.indexOf(':');
		return colon < 0 ? null : pair.slice(colon + 1);
	} catch {
		return null;
	}
}

/** Compares digests, so that the time taken tells nothing of the password. */
async function same(a: string, b: string): Promise<boolean> {
	const [x, y] = await Promise.all([a, b].map(async (text) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))));
	return x.reduce((difference, byte, i) => difference | (byte ^ y[i]), 0) === 0;
}
