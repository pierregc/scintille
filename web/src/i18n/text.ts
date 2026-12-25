import type { Dictionary } from './index';

/** Text and settings of the page's language, for its scripts. */
export type Text = Dictionary['live'] & Pick<Dictionary, 'locale' | 'view'> & { lang: string };

let text: Text | undefined;

/** The text the page carries as JSON, so that it loads its own language only. */
export function pageText(): Text {
	return (text ??= JSON.parse(document.querySelector('[data-text]')?.textContent ?? '') as Text);
}

/** Puts values in the `{places}` of a text. */
export function fill(template: string, values: Record<string, string | number>): string {
	return template.replace(/\{(\w+)\}/g, (_, place: string) => String(values[place]));
}
