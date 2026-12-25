import type { Country, RegionDetail, RegionIndex, RegionStorm, Source } from '../contract/types';
import { mainSatellites } from './list';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The index is written every hour, half an hour after the hour it counts. */
export const STALE_MS = 3 * HOUR;
/** A satellite sees a flash somewhere every few seconds; MTG LI sends a file every 10 minutes. */
export const SILENT_MS = 10 * 60_000;
/** Below this share of the expected files, a day's count is a minimum. */
export const COMPLETE = 0.9;
/** How long a storm can be replayed. */
const REPLAY_MS = 60 * DAY;

/** `partial`: some data is missing, the count is a minimum; `missing`: there was none to count. */
export type State = 'complete' | 'partial' | 'missing';

export interface Count {
	flashes: number;
	state: State;
}

export interface Day extends Count {
	/** 00:00 UTC. */
	start: number;
}

export interface Period extends Count {
	from: number;
	/** 00:00 UTC of the last day. */
	to: number;
	days: number;
}

export interface Figures {
	/** End of the last hour counted. */
	until: number;
	/** The index has not been written for hours. */
	stale: boolean;
	/** Satellites of the country that went silent before `until`, with their last flash. */
	silent: { source: Source; since: number | null }[];
	lastHour: Count;
	lastDay: Count;
	/** No lightning in the last 24 hours, and nothing missing that could hide some. */
	quiet: boolean;
	/** Closed UTC days, oldest first. */
	days: Day[];
	/** Whether the last of them is yesterday. */
	yesterday: boolean;
	/** Sums over the last days. */
	periods: Period[];
	latest: RegionStorm[];
	biggest: RegionStorm[];
}

function sum(days: Day[]): Period {
	return {
		from: days[0].start,
		to: days[days.length - 1].start,
		days: days.length,
		flashes: days.reduce((total, day) => total + day.flashes, 0),
		state: days.some((day) => day.state !== 'complete') ? 'partial' : 'complete',
	};
}

/** What the page of a country says, from its two files. */
export function countryFigures(country: Country, index: RegionIndex, detail: RegionDetail, now: number): Figures {
	const counts = index.regions.find((region) => region.code === country.code);
	if (!counts) throw new Error(`no ${country.code} in the index`);
	const until = Date.parse(index.until);
	const satellites = mainSatellites(country).map((source) => {
		const time = index.sources.find((item) => item.source === source)?.last_observation_time;
		return { source, since: time ? Date.parse(time) : null };
	});
	/** Whether the satellites sent data up to `end`, given that the period began at `start`. */
	const state = (start: number, end: number): State => {
		if (satellites.every(({ since }) => since === null || since <= start)) return 'missing';
		return satellites.some(({ since }) => since === null || since < end - SILENT_MS) ? 'partial' : 'complete';
	};
	const days = detail.days.map(({ day, flashes, completeness }): Day => {
		const start = Date.parse(day);
		if (completeness === null) return { start, flashes, state: state(start, start + DAY) };
		return { start, flashes, state: completeness >= COMPLETE ? 'complete' : completeness > 0 ? 'partial' : 'missing' };
	});
	const last = days.at(-1);
	const stale = now - until > STALE_MS;
	let recent = state(until - DAY, until);
	// Its missing hours may be among the last 24.
	if (recent === 'complete' && last && last.state !== 'complete' && last.start + DAY > until - DAY) recent = 'partial';
	const replayable = (storm: RegionStorm) => Date.parse(storm.t_start) > now - REPLAY_MS;
	return {
		until,
		stale,
		silent: satellites.filter(({ since }) => since === null || since < until - SILENT_MS),
		lastHour: { flashes: counts.last_hour, state: state(until - HOUR, until) },
		lastDay: { flashes: counts.last_24_hours, state: recent },
		quiet: !stale && recent === 'complete' && counts.last_24_hours === 0,
		days,
		yesterday: last !== undefined && last.start === Math.floor(now / DAY) * DAY - DAY,
		periods: [7, 30].filter((_, i, all) => days.length > (all[i - 1] ?? 1)).map((length) => sum(days.slice(-length))),
		latest: detail.latest_storms.filter(replayable),
		biggest: detail.biggest_storms.filter(replayable),
	};
}
