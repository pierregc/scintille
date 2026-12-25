import type en from './en';
import type { Text } from './text';

type Wording<T> = T extends string ? string : T extends number ? number : { [K in keyof T]: Wording<T[K]> };
/** What a language file holds. */
export type Dictionary = Wording<typeof en>;

export const DEFAULT_LANG = 'en';

const files = import.meta.glob<Dictionary>('./??.ts', { eager: true, import: 'default' });

/** Every language of the site by its code, from the files of this folder. */
export const DICTIONARIES: Record<string, Dictionary> = Object.fromEntries(
	Object.entries(files).map(([path, dictionary]) => [path.slice(2, 4), dictionary]),
);

export const LANGS = Object.keys(DICTIONARIES).sort((a, b) => Number(b === DEFAULT_LANG) - Number(a === DEFAULT_LANG) || a.localeCompare(b));

/** Address of a page in a language: English at the root, the others under their code. */
export function localePath(lang: string, path: string): string {
	return lang === DEFAULT_LANG ? path : `/${lang}${path}`;
}

/** The versions of a page for `hreflang`; visitors of any other language get English. */
export function alternates(path: string): { lang: string; path: string }[] {
	return [...LANGS.map((lang) => ({ lang, path: localePath(lang, path) })), { lang: 'x-default', path }];
}

/** The part of a dictionary the page hands to its scripts. */
export function textOf(lang: string): Text {
	const { locale, view, live } = DICTIONARIES[lang];
	return { lang, locale, view, ...live };
}
