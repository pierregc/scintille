import type { Country, RegionStorm, Source } from '../contract/types';
import { LIVE_DELAY_MS } from '../globe/live/delay';
import { DICTIONARIES, LANGS } from '../i18n';
import { fill } from '../i18n/text';
import { COUNTRIES, countryName } from './list';
import type { Count, Period } from './figures';

const SATELLITES: Record<Source, string> = { 'glm-east': 'GOES-East', 'glm-west': 'GOES-West', 'mtg-li': 'Meteosat' };
const HOUR = 3_600_000;

/** Natural Earth's longer names, as storms are labelled. */
const plain = (name: string) => name.replace(/^The /, '').replace(/ of America$/, '');
const byEnglishName = new Map(COUNTRIES.map((country) => [country.names.en, country]));

function build(lang: string) {
	const { country: t, live, locale } = DICTIONARIES[lang];
	// Days before months in English too, as on the globe.
	const dates = lang === 'en' ? 'en-GB' : locale;
	const utc = { timeZone: 'UTC' } as const;
	const day = new Intl.DateTimeFormat(dates, { ...utc, day: 'numeric', month: 'long' });
	const fullDay = new Intl.DateTimeFormat(dates, { ...utc, day: 'numeric', month: 'long', year: 'numeric' });
	const number = new Intl.NumberFormat(locale);
	const share = new Intl.NumberFormat(locale, { style: 'percent', roundingMode: 'floor' });
	const list = new Intl.ListFormat(locale);
	const [seconds, minutes] = ['second', 'minute'].map((unit) => new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'long' }));
	const time = (ms: number) => new Date(ms).toISOString().slice(11, 16);
	const names = (sources: Source[]) => list.format(sources.map((source) => SATELLITES[source]));

	return {
		number: (n: number) => number.format(n),
		day: (ms: number) => day.format(ms),
		/** A text with an instant in it, `{time}` and `{date}`. */
		at: (template: string, ms: number, values: Record<string, string> = {}) => fill(template, { time: time(ms), date: fullDay.format(ms), ...values }),
		hour: (end: number) => `${time(end - HOUR)}–${time(end)} UTC`,
		range: ({ from, to }: Pick<Period, 'from' | 'to'>) => day.formatRange(from, to),
		/** A count, as a minimum when some of its data is missing. */
		count: ({ flashes, state }: Count) => {
			if (state === 'missing' || (state === 'partial' && flashes === 0)) return t.missing;
			return state === 'partial' ? fill(t.atLeast, { n: number.format(flashes) }) : number.format(flashes);
		},
		/** How far the globe plays behind the clock over the country. */
		delay: (sources: Source[]) => {
			const behind = Math.max(...sources.map((source) => LIVE_DELAY_MS[source])) / 1000;
			const delay = behind < 120 ? seconds.format(behind) : minutes.format(Math.round(behind / 60));
			return fill(t.delay, { satellites: names(sources), delay });
		},
		satellites: names,
		/** Never rounded up to the whole country. */
		share: (coverage: number) => share.format(coverage),
		/** Published name of a storm without the country the page is about, or with another one in the page's language. */
		stormName: ({ label }: Pick<RegionStorm, 'label'>, country: Country) => {
			const sea = label.match(/^(.+), off (.+)$/);
			if (sea) return fill(live.offshore, { sea: sea[1], place: sea[2] });
			const parts = label.split(', ');
			const named = byEnglishName.get(plain(parts[parts.length - 1]));
			if (!named) return label;
			if (named === country && parts.length > 1) return parts.slice(0, -1).join(', ');
			return [...parts.slice(0, -1), countryName(named, lang)].join(', ');
		},
		stormFacts: ({ t_start, flashes, level }: RegionStorm) =>
			fill(t.storm, { date: day.format(Date.parse(t_start)), n: number.format(flashes), level: live.levels[Math.min(Math.max(level, 1), live.levels.length) - 1] }),
	};
}

export type Words = ReturnType<typeof build>;

const built = new Map(LANGS.map((lang) => [lang, build(lang)]));

/** Formats of a language. Creating them is most of a page's cost, so it is done once, before any request. */
export function words(lang: string): Words {
	return built.get(lang) ?? build(lang);
}
