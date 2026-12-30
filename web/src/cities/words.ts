import type { City } from '../contract/types';
import type { Clock } from '../countries/clock';
import { words } from '../countries/words';
import { DICTIONARIES } from '../i18n';
import { placeName } from '../i18n/places';
import { fill } from '../i18n/text';
import type { Passage, Stretch } from './figures';
import { inCity } from './list';

/** What the page of a city says, in its language. */
export function cityWords(city: City, clock: Clock) {
	const { city: t, live } = DICTIONARIES[city.language];
	const w = words(city.language, clock);

	/** The flashes of a stretch, from the first to the last. */
	const seen = (stretch: Stretch) => {
		const { flashes, first, last, state } = stretch;
		if (first === null || last === null) return state === 'complete' ? t.none : t.missing;
		const template = flashes === 1 ? t.one : t.some;
		return fill(template, { n: w.count(stretch), first: w.time(first), last: w.time(last) });
	};
	return {
		...w,
		seen,
		sentence: (text: string) => text.charAt(0).toLocaleUpperCase(city.language) + text.slice(1),
		/** The first sentence of the page. */
		answer: (night: Stretch) =>
			fill(night.running ? t.now : t.last, { in: inCity(city), time: w.time(night.end), what: seen(night) }),
		/** A sentence that stands on its own, to be quoted; none while a night can still change. */
		quote: (night: Stretch) => {
			const { flashes, state, running, first, last } = night;
			if (running || state !== 'complete' || flashes < 2 || first === null || last === null) return undefined;
			return fill(t.quote, {
				dates: w.dates(night.start, night.close),
				in: inCity(city),
				n: w.number(flashes),
				satellite: w.satellites([city.source]),
				first: w.time(first),
				last: w.time(last),
				agency: city.source === 'mtg-li' ? 'EUMETSAT' : 'NOAA',
			});
		},
		most: ({ peak }: Stretch) =>
			peak ? fill(t.most, { n: w.number(peak.flashes), from: w.time(peak.start), to: w.time(peak.start + 30 * 60_000) }) : undefined,
		passage: ({ start, end }: Passage) => {
			const [from, to] = [w.time(start), w.time(end)];
			return `${w.dayAt(start)}, ${from === to ? from : `${from}–${to}`}`;
		},
		passageFacts: ({ name, flashes, level, distance_km }: Passage) => {
			const distance = distance_km < 1 ? t.over : fill(t.away, { km: w.number(Math.round(distance_km)) });
			return fill(t.storm, { name: placeName(name, city.language), n: w.number(flashes), level: live.levels[Math.min(Math.max(level, 1), live.levels.length) - 1], distance });
		},
	};
}

export type CityWords = ReturnType<typeof cityWords>;
