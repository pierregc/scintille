/** Edge cache and headers of the pages rendered on demand (ADR 0005). */

/** Seconds a page stays in the edge cache, by status; any other status is never stored. */
const EDGE_SECONDS: Partial<Record<number, number>> = { 200: 300, 404: 60 };
const BROWSER_SECONDS = 60;
const RETRY_SECONDS = 300;

export type PageCache = Pick<Cache, 'match' | 'put'>;

/** Where a page is kept: one entry per address and deployed version, whatever the query. */
export function cacheKey(url: URL, version: string): Request {
	return new Request(`${url.origin}${url.pathname}?v=${encodeURIComponent(version)}`);
}

/** The headers `public/_headers` gives to static pages, which the Worker's own answers lack. */
export function securityHeaders(file: string): Record<string, string> {
	const lines = file.split('\n');
	const start = lines.indexOf('/*') + 1;
	const end = lines.findIndex((line, i) => i >= start && !/^\s+\S/.test(line));
	return Object.fromEntries(
		lines.slice(start, end === -1 ? undefined : end).map((line) => {
			const colon = line.indexOf(':');
			return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
		}),
	);
}

export interface PageOptions {
	/** Deployed version, so a deploy never serves a page of the one before. */
	version: string;
	/** Sent with every answer. */
	headers: Record<string, string>;
	cache?: PageCache;
}

/** Serves a page from the edge cache, or renders and keeps it. */
export async function servePage(request: Request, { version, headers, cache }: PageOptions, render: () => Promise<Response>): Promise<Response> {
	const key = cacheKey(new URL(request.url), version);
	const answer = (status: number, body: string | ReadableStream | null, seconds: number, more: Record<string, string> = {}) =>
		new Response(status === 404 || request.method === 'HEAD' ? null : body, {
			status,
			headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': seconds ? `public, max-age=${seconds}` : 'no-store', ...more },
		});
	const cached = await cache?.match(key);
	// Its own headers would stretch the browser's copy to the edge duration.
	if (cached) return answer(cached.status, cached.body, BROWSER_SECONDS);
	const page = await render();
	const { status } = page;
	if (status === 503) return answer(status, page.body, 0, { 'Retry-After': String(RETRY_SECONDS) });
	const location = page.headers.get('Location');
	if (location) return answer(status, null, BROWSER_SECONDS, { Location: location });
	const edge = EDGE_SECONDS[status];
	if (!edge) return page;
	// Read whole before it is kept, so a page that fails halfway is never stored.
	const body = await page.text();
	if (cache && request.method === 'GET') await cache.put(key, answer(status, body, edge)).catch(() => undefined);
	return answer(status, body, BROWSER_SECONDS);
}
