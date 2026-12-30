import type { City, CityDetail, CityMap, CityPeriod, CityStorm } from '../contract/types';
import type { Clock } from '../countries/clock';
import { type Count, DAY, type Day, measured, NIGHT_MS, type Period, REPLAY_MS, STALE_MS, sum } from '../countries/figures';

/** How long any past moment can be replayed; the archive keeps 21 days. */
const PAST_MS = 20 * DAY;

/** Flashes within 25 km, and within 50 km. */
export interface Around extends Count {
	wide: number;
}

export interface CityDay extends Day, Around {}
export interface CitySum extends Period, Around {}

/** A night, or a day. */
export interface Stretch extends Around {
	start: number;
	/** Its end, or that of what is counted of it. */
	end: number;
	/** Its end once over. */
	close: number;
	running: boolean;
	first: number | null;
	last: number | null;
	peak: { start: number; flashes: number } | null;
	/** Flashes of each hour counted. */
	hours: number[];
}

export interface Passage extends Omit<CityStorm, 'start' | 'end' | 'closest'> {
	start: number;
	end: number;
}

export interface CityFigures {
	/** End of the last hour counted. */
	until: number;
	/** The file has not been written for hours. */
	stale: boolean;
	night?: Stretch;
	before?: Stretch;
	today?: Stretch;
	/** The latest day with lightning, when the night had none. */
	latest?: Stretch;
	/** Flashes of the night, or of `latest`. */
	map?: CityMap;
	/** Address of the picture of the night, once drawn with the same count. */
	picture?: string;
	/** Closed days, oldest first. */
	days: CityDay[];
	yesterday?: CityDay;
	/** Sums over the last days. */
	periods: CitySum[];
	storms: Passage[];
}

const DATA_URL = 'https://data.scintille.app/';

/** The night is in the address, so that a network that keeps pictures asks for the new one. */
function pictureOf({ night, picture }: CityDetail): string | undefined {
	if (!picture || picture.start !== night.start || picture.flashes !== night.flashes) return undefined;
	return `${DATA_URL}${picture.path}?night=${picture.start.slice(0, 10)}`;
}

const time = (stamp: string | null) => (stamp === null ? null : Date.parse(stamp));

export function cityFigures(detail: CityDetail, clock: Clock, now: number): CityFigures {
	const until = Date.parse(detail.until);
	const stretch = (period: CityPeriod): Stretch | undefined => {
		const { start, end, flashes, within_50_km: wide, completeness, first, last, peak, hours } = period;
		const close = Date.parse(end);
		return completeness === null ? undefined : {
			start: Date.parse(start),
			end: Math.min(close, until),
			close,
			running: until < close,
			flashes,
			wide,
			state: measured(completeness),
			first: time(first),
			last: time(last),
			peak: peak && { start: Date.parse(peak.start), flashes: peak.flashes },
			hours,
		};
	};
	const days = detail.days.map((day): CityDay => (
		{ date: Date.parse(day.day), flashes: day.flashes, wide: day.within_50_km, state: measured(day.completeness) }
	));
	const today = Math.floor(clock.shown(now) / DAY) * DAY;
	const current = now - Date.parse(detail.night.end) < NIGHT_MS;
	const night = current ? stretch(detail.night) : undefined;
	const latest = detail.night.flashes === 0 && detail.last_lightning ? stretch(detail.last_lightning) : undefined;
	return {
		until,
		stale: now - until > STALE_MS,
		night,
		before: current ? stretch(detail.night_before) : undefined,
		today: clock.shown(Date.parse(detail.today.start)) === today ? stretch(detail.today) : undefined,
		latest,
		map: night || latest ? (detail.map ?? undefined) : undefined,
		picture: night && pictureOf(detail),
		days,
		yesterday: days.findLast(({ date }) => date === today - DAY),
		periods: [7, 30].filter((_, i, all) => days.length > (all[i - 1] ?? 1)).map((length) => {
			const last = days.slice(-length);
			return { ...sum(last), wide: last.reduce((total, day) => total + day.wide, 0) };
		}),
		storms: detail.storms
			.map((storm) => ({ ...storm, start: Date.parse(storm.start), end: Date.parse(storm.end) }))
			.filter(({ start }) => start > now - REPLAY_MS),
	};
}

/** Low enough for the map with the names of the towns. */
const REPLAY_KM = 250;
/** Wide enough to see a storm come. */
const LIVE_KM = 900;
const AHEAD_MS = 5 * 60_000;

/** Address of the globe, live over the city. */
export function liveQuery({ lat, lon }: Pick<City, 'lat' | 'lon'>): string {
	return `?view=${lat},${lon},${LIVE_KM},0`;
}

/** Address of the globe, playing a stretch over the city from just before its first flash; none once the archive has left it behind. */
export function replayQuery({ lat, lon }: Pick<City, 'lat' | 'lon'>, { first }: Pick<Stretch, 'first'>, now: number): string | undefined {
	if (first === null || first < now - PAST_MS) return undefined;
	const start = `${new Date(first - AHEAD_MS).toISOString().slice(0, 16)}:00Z`;
	return `?time=${start}&view=${lat},${lon},${REPLAY_KM},0`;
}

const EARLY = [47, 98, 184];
const LATE = [230, 240, 255];

/** A colour for each hour of a map, from the first with lightning to the last: the later, the lighter. */
export function hourColors({ minute }: Pick<CityMap, 'minute'>): (hour: number) => string {
	const [first, last] = [minute[0], minute[minute.length - 1]].map((value) => Math.floor(value / 60));
	return (hour) => {
		const at = last > first ? Math.min(Math.max((hour - first) / (last - first), 0), 1) : 1;
		return `#${EARLY.map((from, i) => Math.round(from + (LATE[i] - from) * at).toString(16).padStart(2, '0')).join('')}`;
	};
}
