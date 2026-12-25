import { describe, expect, it } from 'vitest';
import { alternates, DICTIONARIES, LANGS, localePath, textOf } from './index';
import { fill } from './text';

/** Every text of a dictionary by its key, such as `live.levels.0`. */
function texts(value: unknown, key = ''): [string, string][] {
	if (typeof value === 'string') return [[key, value]];
	if (typeof value !== 'object' || value === null) return [];
	return Object.entries(value).flatMap(([name, item]) => texts(item, key ? `${key}.${name}` : name));
}
const places = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort().join();

// Lists each language makes its own.
const FREE = /^(seo\.keywords|live\.map\.names)\./;
const english = new Map(texts(DICTIONARIES.en).filter(([key]) => !FREE.test(key)));

describe.each(LANGS.filter((lang) => lang !== 'en'))('%s', (lang) => {
	const own = texts(DICTIONARIES[lang]).filter(([key]) => !FREE.test(key));

	it('has the same keys as English, lists included, and no empty text', () => {
		expect(own.map(([key]) => key).sort()).toEqual([...english.keys()].sort());
		expect(own.filter(([, text]) => !text.trim())).toEqual([]);
	});

	it('fills only the places English fills', () => {
		const unknown = own.filter(([key, text]) => places(text) !== places(english.get(key) ?? ''));
		expect(unknown).toEqual([]);
	});

	it('uses a locale of its own language', () => {
		expect(DICTIONARIES[lang].locale.startsWith(`${lang}-`)).toBe(true);
	});
});

it('keeps English at the root and first', () => {
	expect(LANGS[0]).toBe('en');
	expect(localePath('en', '/live/')).toBe('/live/');
	expect(localePath('fr', '/live/')).toBe('/fr/live/');
	expect(localePath('fr', '/')).toBe('/fr/');
});

it('lists every version of a page, English for everyone else', () => {
	expect(alternates('/')).toEqual(expect.arrayContaining([
		{ lang: 'en', path: '/' },
		{ lang: 'fr', path: '/fr/' },
		{ lang: 'x-default', path: '/' },
	]));
	expect(alternates('/')).toHaveLength(LANGS.length + 1);
});

it('hands scripts their own language only', () => {
	const text = textOf('fr');
	expect(text).toMatchObject({ lang: 'fr', locale: 'fr-FR', live: 'En direct' });
	expect(text).not.toHaveProperty('page');
});

it('fills places by name', () => {
	expect(fill('{n} on {day}, {n}', { n: 2, day: 'Monday' })).toBe('2 on Monday, 2');
});
