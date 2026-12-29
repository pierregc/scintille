import { describe, expect, it } from 'vitest';
import { refuse } from './private';

const PASSWORD = 'k3yk3yk3yk3yk3yk3yk3yk3yk3yk3yk3yk3yk3yk3yk=';
const basic = (text: string) => `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(text)))}`;
const ask = (authorization?: string, password: string | undefined = PASSWORD, method = 'GET') =>
	refuse(new Request('https://scintille.app/private/visits/', { method, headers: authorization ? { Authorization: authorization } : {} }), password, { 'X-Frame-Options': 'DENY' });

describe('refuse', () => {
	it('answers 404 without the secret, whatever is sent', async () => {
		for (const authorization of [undefined, basic('me:'), basic(`me:${PASSWORD}`)]) {
			const response = await refuse(new Request('https://scintille.app/private/visits/', { headers: authorization ? { Authorization: authorization } : {} }), undefined);
			expect(response?.status).toBe(404);
			expect(response?.headers.get('WWW-Authenticate')).toBeNull();
		}
		expect((await ask(basic('me:'), ''))?.status).toBe(404);
	});

	it('answers 401 to a missing, wrong or broken password', async () => {
		for (const authorization of [undefined, basic('me:wrong'), basic(`me:${PASSWORD}x`), basic(PASSWORD), basic('me:é'), 'Basic %%%', 'Basic a', `Bearer ${PASSWORD}`]) {
			const response = await ask(authorization);
			expect(response?.status, authorization).toBe(401);
			expect(response?.headers.get('WWW-Authenticate')).toMatch(/^Basic /);
		}
	});

	it('is never cached nor indexed, and keeps the headers of the site', async () => {
		const headers = (await ask())?.headers;
		expect(headers?.get('Cache-Control')).toBe('no-store');
		expect(headers?.get('X-Robots-Tag')).toContain('noindex');
		expect(headers?.get('X-Frame-Options')).toBe('DENY');
	});

	it('lets the password in with any user name, to read only', async () => {
		expect(await ask(basic(`me:${PASSWORD}`))).toBeNull();
		expect(await ask(basic(`:${PASSWORD}`))).toBeNull();
		expect(await ask(basic('me:a:b'), 'a:b')).toBeNull();
		expect((await ask(basic(`me:${PASSWORD}`), PASSWORD, 'POST'))?.status).toBe(405);
	});
});
