import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { changedPages, submission } from './indexnow.mjs';

const sitemap = (pages: Record<string, string | null>) =>
	`<urlset>${Object.entries(pages)
		.map(([path, day]) => `<url><loc>https://scintille.app${path}</loc>${day ? `<lastmod>${day}</lastmod>` : ''}</url>`)
		.join('')}</urlset>`;

describe('IndexNow', () => {
	const before = sitemap({ '/': '2026-12-10', '/privacy/': '2026-10-29', '/status/': '2026-12-03' });

	it('sends the one page that changed', () => {
		const after = sitemap({ '/': '2026-12-10', '/privacy/': '2026-12-26', '/status/': '2026-12-03' });
		expect(changedPages(before, after)).toEqual(['https://scintille.app/privacy/']);
	});

	it('sends new pages, and nothing when nothing changed', () => {
		expect(changedPages(before, before)).toEqual([]);
		expect(changedPages(before, before.replace('</urlset>', '<url><loc>https://scintille.app/fr/</loc></url></urlset>'))).toEqual(['https://scintille.app/fr/']);
	});

	it('refuses to compare with something else than a sitemap', () => {
		expect(() => changedPages('<html>Error</html>', before)).toThrow('not a sitemap');
	});

	it('names a key file served at the root', () => {
		const key = readFileSync(join(import.meta.dirname, '..', 'public', 'indexnow.txt'), 'utf8');
		expect(key).toMatch(/^[0-9a-f]{32}$/);
		expect(submission(['https://scintille.app/'], key)).toEqual({
			host: 'scintille.app',
			key,
			keyLocation: 'https://scintille.app/indexnow.txt',
			urlList: ['https://scintille.app/'],
		});
	});
});
