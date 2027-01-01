import type { StormSummary } from '../../contract/types';
import type { FocusStatus } from '../../globe/focus';
import { ACTIVE_STALE_MS } from '../../globe/focus/active';
import { formatAge, SOURCE_LABELS } from '../../globe/live/freshness';
import { SAME_TIME_MS, type TrackObservation } from '../../globe/scene-time';
import { placeNames } from '../../i18n/places';
import { fill, type Text } from '../../i18n/text';

const pad = (n: number) => String(n).padStart(2, '0');

export interface WallTime {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The visitor's IANA time zone. */
export function localZone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** Calendar fields of an instant in a time zone (month 1 to 12). */
export function wallTime(ms: number, timeZone = localZone()): WallTime {
	let fmt = formatters.get(timeZone);
	if (!fmt) {
		fmt = new Intl.DateTimeFormat('en-US', {
			timeZone,
			hourCycle: 'h23',
			year: 'numeric',
			month: 'numeric',
			day: 'numeric',
			hour: 'numeric',
			minute: 'numeric',
			second: 'numeric',
		});
		formatters.set(timeZone, fmt);
	}
	const parts: Record<string, number> = {};
	for (const p of fmt.formatToParts(ms)) if (p.type !== 'literal') parts[p.type] = Number(p.value);
	return {
		year: parts.year,
		month: parts.month,
		day: parts.day,
		hour: parts.hour,
		minute: parts.minute,
		second: parts.second,
	};
}

/** `HH:MM:SS` in the time zone. */
export function formatTime(ms: number, timeZone?: string): string {
	const w = wallTime(ms, timeZone);
	return `${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}`;
}

const dateFormatters = new Map<string, Intl.DateTimeFormat>();

/** `09 Oct 2026` in the time zone, with the month in the locale; German numbers its days, `09. Okt. 2026`. */
export function formatDate(ms: number, timeZone = localZone(), locale = 'en-US'): string {
	const key = `${locale} ${timeZone}`;
	let fmt = dateFormatters.get(key);
	if (!fmt) {
		fmt = new Intl.DateTimeFormat(locale, { timeZone, day: '2-digit', month: 'short', year: 'numeric' });
		dateFormatters.set(key, fmt);
	}
	const parts = fmt.formatToParts(ms);
	const { day, month, year } = Object.fromEntries(parts.map((p) => [p.type, p.value]));
	const dot = parts.some((p) => p.type === 'literal' && p.value.startsWith('.')) ? '.' : '';
	return `${day}${dot} ${month} ${year}`;
}

/** Offset of the zone at `ms` (`UTC+1`, `UTC−5`, `UTC+5:30`), never a city. */
export function zoneLabel(timeZone = localZone(), ms = Date.now()): string {
	const offset = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortOffset' })
		.formatToParts(ms)
		.find((p) => p.type === 'timeZoneName')?.value;
	return (offset ?? 'GMT').replace('GMT', 'UTC').replace('-', '\u2212');
}

/** A storm's published English name, with its country in the language of the page. */
export function stormLabel({ label, country_code }: Pick<StormSummary, 'label' | 'country_code'>, t: Text): string {
	if (!country_code) return label.replace(/^(.+), off (.+)$/, (_, sea: string, place: string) => fill(t.offshore, { sea, place }));
	const parts = label.split(', ');
	const places = placeNames(parts.slice(0, -1), t.lang);
	const last = parts[parts.length - 1];
	if (t.lang === 'en' || !/^[A-Z]{2}$/.test(country_code)) return [...places, last].join(', ');
	const country = new Intl.DisplayNames(t.locale, { type: 'region', fallback: 'none' }).of(country_code);
	return [...places, country ?? last].join(', ');
}

/** Name of an ADR 0009 level. */
export function levelName(level: number, t: Text): string {
	return t.levels[Math.min(Math.max(level, 1), t.levels.length) - 1];
}

/** ` · 40 min earlier` or ` · 20 min later` than the scene; empty when close to it. */
export function ageSuffix(time: number, reference: number, t: Text): string {
	const age = reference - time;
	if (!(Math.abs(age) >= SAME_TIME_MS)) return '';
	return ` · ${fill(age > 0 ? t.earlier : t.later, { age: formatAge(Math.abs(age), t.day) })}`;
}

/** Where the storm was last seen at the scene time; empty before its first position. */
export function positionCaption(observation: TrackObservation, reference: number, t: Text, timeZone?: string): string {
	if (observation.time === null) return '';
	const time = formatTime(observation.time, timeZone).slice(0, 5);
	if (observation.state === 'lost') return fill(t.noPosition, { time });
	return fill(t.observed, { time }) + ageSuffix(observation.time, reference, t);
}

/** Second line of an open replay once its storm has ended. */
export function endedCaption(storm: { t_end: string; closed: boolean }, reference: number, t: Text, timeZone?: string): string {
	const end = Date.parse(storm.t_end);
	return storm.closed && reference > end ? fill(t.ended, { time: formatTime(end, timeZone).slice(0, 5) }) : '';
}

/** Lines under a storm picked on the live globe. */
export function liveCaption(
	{ live, observation, observed }: Pick<FocusStatus, 'live' | 'observation' | 'observed'>,
	wall: number,
	t: Text,
	timeZone?: string,
): string[] {
	if (!live) return [];
	const hhmm = (ms: number) => formatTime(ms, timeZone).slice(0, 5);
	const { cell, end } = live;
	const lines = [fill(t.activity, { storm: cell.name ?? t.storm, level: levelName(cell.level, t) })];
	if (end?.reason === 'expired' && end.tEnd !== null) lines.push(fill(t.ended, { time: hhmm(end.tEnd) }));
	else if (end?.reason === 'source-gap' && end.tEnd !== null) {
		lines.push(fill(t.sourceGap, { sources: cell.sources.map((s) => SOURCE_LABELS[s] ?? s).join(', '), time: hhmm(end.tEnd) }));
	} else if (end) lines.push(t.lost);
	else lines.push(positionCaption({ state: observation.state, time: observation.point?.time ?? null }, observed, t, timeZone));
	if (live.merged) lines.push(fill(t.merged, { storm: live.merged.name ?? t.followedStorm, time: hhmm(live.merged.at) }));
	if (live.splits.length === 1) lines.push(fill(t.split, { time: hhmm(Date.parse(live.splits[0].t_start)) }));
	else if (live.splits.length > 1) lines.push(fill(t.splits, { n: live.splits.length }));
	if (wall - live.publishedAt > ACTIVE_STALE_MS) lines.push(fill(t.updatesDelayed, { time: hhmm(live.publishedAt) }));
	return lines.filter(Boolean);
}

/** What the flashes shown are, under the choice; nothing to say when each shows alone. */
export function shownCaption(minutes: number, t: Text): string {
	if (minutes === 0) return '';
	return minutes === 1 ? t.shownMinute : fill(t.shownMinutes, { n: minutes });
}
