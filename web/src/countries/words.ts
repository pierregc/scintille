import type { Country, RegionStorm, Source } from '../contract/types';
import { LIVE_DELAY_MS } from '../globe/live/delay';
import { DICTIONARIES, LANGS } from '../i18n';
import { placeNames } from '../i18n/places';
import { fill } from '../i18n/text';
import { type Clock, UTC } from './clock';
import type { Count, Night, Period } from './figures';
import { COUNTRIES, countryName } from './list';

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
	const hour = (clock: Clock, ms: number) => new Date(clock.shown(ms)).toISOString().slice(11, 16);
	const names = (sources: Source[]) => list.format(sources.map((source) => SATELLITES[source]));

	return (clock: Clock) => ({
		number: (n: number) => number.format(n),
		day: (date: number) => day.format(date),
		/** A text with an instant in it, `{time}`, `{zone}` and `{date}`. */
		at: (template: string, ms: number, values: Record<string, string> = {}) =>
			fill(template, { time: hour(clock, ms), zone: clock.zone(ms), date: fullDay.format(clock.shown(ms)), ...values }),
		time: (ms: number) => hour(clock, ms),
		dayAt: (ms: number) => day.format(clock.shown(ms)),
		hour: (end: number) => `${hour(clock, end - HOUR)}–${hour(clock, end)} ${clock.zone(end)}`,
		/** A text about a night, `{from}`, `{to}`, `{zone}` and `{dates}`. */
		night: (template: string, { start, end }: Pick<Night, 'start' | 'end'>) =>
			fill(template, { from: hour(clock, start), to: hour(clock, end), zone: clock.zone(end), dates: day.formatRange(clock.shown(start), clock.shown(end)) }),
		/** The dates of a night, with their year. */
		dates: (start: number, end: number) => fullDay.formatRange(clock.shown(start), clock.shown(end)),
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
			if (!named) return placeNames(parts, lang).join(', ');
			if (named === country && parts.length > 1) return placeNames(parts.slice(0, -1), lang).join(', ');
			return [...placeNames(parts.slice(0, -1), lang), countryName(named, lang)].join(', ');
		},
		stormFacts: ({ t_start, flashes, level }: RegionStorm) =>
			fill(t.storm, { date: day.format(clock.shown(Date.parse(t_start))), n: number.format(flashes), level: live.levels[Math.min(Math.max(level, 1), live.levels.length) - 1] }),
	});
}

export type Words = ReturnType<ReturnType<typeof build>>;

const built = new Map(LANGS.map((lang) => [lang, build(lang)]));

/** Formats of a language. Creating them is most of a page's cost, so it is done once, before any request. */
export function words(lang: string, clock = UTC): Words {
	return (built.get(lang) ?? build(lang))(clock);
}
