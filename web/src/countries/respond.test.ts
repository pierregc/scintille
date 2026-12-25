import { describe, expect, it, vi } from 'vitest';
import rules from '../../public/_headers?raw';
import { cacheKey, securityHeaders, servePage } from './respond';

/** An edge cache in memory. */
function edge() {
	const kept = new Map<string, Response>();
	return {
		kept,
		match: async (key: RequestInfo | URL) => kept.get((key as Request).url)?.clone(),
		put: async (key: RequestInfo | URL, response: Response) => { kept.set((key as Request).url, response); },
	};
}

const headers = { 'X-Frame-Options': 'DENY' };
const request = (path = '/live/france/', init?: RequestInit) => new Request(`https://scintille.app${path}`, init);
const page = (status: number, more: HeadersInit = {}) => vi.fn(async () => new Response(`page ${status}`, { status, headers: more }));

describe('answers of the country pages', () => {
	it.each([
		[200, 'public, max-age=300'],
		[404, 'public, max-age=60'],
	])('keeps a %i at the edge under %s, and a minute in the browser', async (status, kept) => {
		const cache = edge();
		const render = page(status);
		const first = await servePage(request(), { version: 'a', headers, cache }, render);
		const second = await servePage(request('/live/france/?utm_source=x'), { version: 'a', headers, cache }, render);
		expect(render).toHaveBeenCalledOnce();
		expect([...cache.kept.values()].map((response) => response.headers.get('Cache-Control'))).toEqual([kept]);
		for (const response of [first, second]) {
			expect(response.status).toBe(status);
			expect(response.headers.get('Cache-Control')).toBe('public, max-age=60');
			expect(response.headers.get('X-Frame-Options')).toBe('DENY');
			expect(await response.text()).toBe(status === 200 ? 'page 200' : '');
		}
	});

	it('never keeps a 503', async () => {
		const cache = edge();
		const response = await servePage(request(), { version: 'a', headers, cache }, page(503));
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(response.headers.get('Retry-After')).toBe('300');
		expect(cache.kept.size).toBe(0);
	});

	it('renders again after a deploy', async () => {
		const cache = edge();
		await servePage(request(), { version: 'before', headers, cache }, async () => new Response('before'));
		const response = await servePage(request(), { version: 'after', headers, cache }, async () => new Response('after'));
		expect(await response.text()).toBe('after');
		expect(cache.kept.size).toBe(2);
		expect(cacheKey(new URL('https://scintille.app/live/france/?a=1'), 'after').url).toBe('https://scintille.app/live/france/?v=after');
	});

	it('answers HEAD without a body and keeps nothing of it', async () => {
		const cache = edge();
		const response = await servePage(request(undefined, { method: 'HEAD' }), { version: 'a', headers, cache }, page(200));
		expect([response.status, await response.text(), cache.kept.size]).toEqual([200, '', 0]);
	});

	it('passes a redirect on', async () => {
		const response = await servePage(request('/live/france'), { version: 'a', headers, cache: edge() }, page(301, { Location: '/live/france/' }));
		expect([response.status, response.headers.get('Location'), response.headers.get('Cache-Control')]).toEqual([301, '/live/france/', 'public, max-age=60']);
	});

	it('still answers when the cache refuses the page', async () => {
		const response = await servePage(request(), { version: 'a', headers, cache: { ...edge(), put: () => Promise.reject(new Error('full')) } }, page(200));
		expect(await response.text()).toBe('page 200');
	});
});

it('takes the headers of every static page, and only those', () => {
	const all = securityHeaders(rules);
	expect(all['Content-Security-Policy']).toContain("default-src 'self'");
	expect(Object.keys(all)).toEqual(Object.keys(securityHeaders(`${rules}\n/other/*\n  X-Other: 1\n`)));
	expect(securityHeaders('/*\n  A: b: c\n\n/x\n  D: e\n')).toEqual({ A: 'b: c' });
});
