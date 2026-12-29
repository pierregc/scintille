/** Turns counters into what the private page says. No number without its denominator (ADR 0045). */
import { DEVICES } from './device';
import { type Counter, POSITIONS } from './dictionary';
import type { Cell, Day } from './read';

/** Under this many pages, a share says more than it knows. */
export const ENOUGH = 20;

export interface Ratio {
	n: number;
	of: number;
	/** A last message can be lost: the true number may be higher. */
	atLeast: boolean;
	/** Null under `ENOUGH` pages. */
	share: { value: number; low: number; high: number } | null;
}

export interface Row {
	label: string;
	now: Ratio;
	before: Ratio | null;
	/** One step down in the list. */
	sub?: boolean;
	/** Of the pages that tried, those where it worked. */
	worked?: Ratio;
}

export interface Block {
	title: string;
	note?: string;
	rows: Row[];
	/** Parts of one whole, in the order of the rows. */
	split?: { label: string; pages: number; tone: string }[];
}

export interface Part {
	title: string;
	/** The two numbers to read first. */
	leads: Row[];
	blocks: Block[];
}

type Totals = (...counters: Counter[]) => number;

/** Pages of the sum of some counters, over every device or for one slice. */
export function totalsOf(cells: Cell[], slice?: string): Totals {
	const pages = new Map<number, number>();
	for (const [position, own, count] of cells) {
		const kept = slice === undefined ? own === '' || (DEVICES as readonly string[]).includes(own) : own === slice;
		if (kept) pages.set(position, (pages.get(position) ?? 0) + count);
	}
	return (...counters) => counters.reduce((sum, counter) => sum + (pages.get(POSITIONS[counter]) ?? 0), 0);
}

/** Wilson score interval at 95%, which stays right near 0 and 100%. */
export function margin(n: number, of: number): { low: number; high: number } {
	const z = 1.96;
	const p = n / of;
	const centre = p + (z * z) / (2 * of);
	const half = z * Math.sqrt((p * (1 - p)) / of + (z * z) / (4 * of * of));
	const whole = 1 + (z * z) / of;
	return { low: Math.max(0, (centre - half) / whole), high: Math.min(1, (centre + half) / whole) };
}

/** `of` never goes under `n`: a page can lose its first message and not the next. */
export function ratio(n: number, of: number, atLeast = false): Ratio {
	const whole = Math.max(n, of);
	return { n, of: whole, atLeast, share: whole < ENOUGH ? null : { value: n / whole, ...margin(n, whole) } };
}

export function countText({ n, of, atLeast }: Ratio): string {
	if (of === 0) return 'no page yet';
	if (!atLeast) return `${n} of ${of}`;
	return n === 0 ? `none confirmed of ${of}` : `at least ${n} of ${of}`;
}

const percent = (value: number) => Math.round(value * 100);
/** Nothing for an unconfirmed number: it is not 0%. */
export const shareText = ({ n, atLeast, share }: Ratio) => (share && !(atLeast && n === 0) ? `${percent(share.value)}% (${percent(share.low)} to ${percent(share.high)}%)` : '');

const FAILURES = {
	failed_webgl: 'No WebGL 2',
	failed_code: 'Code not loaded',
	failed_start: 'Stopped at start',
	failed_textures: 'Textures not loaded',
	failed_context: 'Graphics context lost',
} as const;
const failures = Object.keys(FAILURES) as (keyof typeof FAILURES)[];

const FIRST_GESTURE = {
	first_gesture_0_5s: 'Under 5 s',
	first_gesture_5_15s: '5 to 15 s',
	first_gesture_15_30s: '15 to 30 s',
	first_gesture_30_60s: '30 s to 1 min',
	first_gesture_60s: 'After 1 min',
} as const;
const delays = Object.keys(FIRST_GESTURE) as (keyof typeof FIRST_GESTURE)[];

export const FEATURES = {
	live_storm: 'Live storm',
	recent_storms: 'Recent storms',
	follow: 'Follow',
	horizon: 'Horizon',
	past: 'Back in time',
	wind: 'Wind',
	clouds: 'Clouds',
	trails: 'Light trails',
	sound: 'Sound',
} as const;

/** The four ways a page can end up. They always add up to `opened`. */
export function outcomesOf(totals: Totals) {
	const shown = totals('shown');
	const failed = totals(...failures);
	// A page that came back has its result counted too.
	const left = Math.max(0, totals('left_under_10s', 'left_over_10s') - totals('back_under_10s', 'back_over_10s'));
	const opened = Math.max(totals('opened'), shown + failed + left);
	return { opened, shown, failed, left, unknown: opened - shown - failed - left };
}

const smoothnessOf = (totals: Totals) => {
	const classed = totals('smooth', 'steady', 'jerky', 'slow');
	const tooShort = totals('too_short');
	const shown = Math.max(totals('shown'), classed + tooShort);
	return { shown, classed, tooShort, unknown: shown - classed - tooShort };
};

/** The four parts of the page, of equal weight. */
export function partsOf(cells: Cell[], cellsBefore: Cell[] | null): Part[] {
	const now = totalsOf(cells);
	const before = cellsBefore && totalsOf(cellsBefore);
	const row = (label: string, read: (totals: Totals) => Ratio, sub = false): Row => ({ label, now: read(now), before: before && read(before), sub });
	const ofShown = (label: string, counter: Counter) => row(label, (t) => ratio(t(counter), t('shown'), true));
	const outcome = outcomesOf(now);
	const smoothness = smoothnessOf(now);
	const outcomeRow = (label: string, key: 'shown' | 'failed' | 'left' | 'unknown') => row(label, (t) => { const o = outcomesOf(t); return ratio(o[key], o.opened); });
	const smoothRow = (label: string, read: (t: Totals) => number) => row(label, (t) => ratio(read(t), smoothnessOf(t).shown));
	const gestures = (t: Totals) => t(...delays);

	/** Shares only when both groups are large enough to compare. */
	const compared = (t: Totals) => {
		const groups = [ratio(t('fluid_60s'), t('smooth', 'steady'), true), ratio(t('rough_60s'), t('jerky', 'slow'), true)];
		return groups.some(({ share }) => !share) ? groups.map((group) => ({ ...group, share: null })) : groups;
	};

	return [
		{
			title: 'Display and smoothness',
			leads: [outcomeRow('showed the globe', 'shown'), row('were smooth or steady, of those with a class', (t) => ratio(t('smooth', 'steady'), t('smooth', 'steady', 'jerky', 'slow')))],
			blocks: [
				{
					title: 'Of the pages opened',
					split: [
						{ label: 'Shown', pages: outcome.shown, tone: 'shown' },
						{ label: 'Failed', pages: outcome.failed, tone: 'failed' },
						{ label: 'Left while loading', pages: outcome.left, tone: 'left' },
						{ label: 'Unknown', pages: outcome.unknown, tone: 'unknown' },
					],
					rows: [
						outcomeRow('Shown', 'shown'),
						outcomeRow('Failed', 'failed'),
						...failures.filter((cause) => now(cause) > 0).map((cause) => row(FAILURES[cause], (t) => ratio(t(cause), outcomesOf(t).opened), true)),
						outcomeRow('Left while loading', 'left'),
						outcomeRow('Unknown', 'unknown'),
					],
				},
				{
					title: 'Wait for the first image, of the pages shown',
					rows: ([['Over 2 s', 'first_image_over_2s'], ['Over 4 s', 'first_image_over_4s'], ['Over 8 s', 'first_image_over_8s'], ['Over 15 s', 'first_image_over_15s']] as const)
						.map(([label, counter]) => row(label, (t) => ratio(t(counter), t('shown')))),
				},
				{
					title: 'Smoothness, of the pages shown',
					split: [
						{ label: 'Smooth', pages: now('smooth'), tone: 'smooth' },
						{ label: 'Steady', pages: now('steady'), tone: 'steady' },
						{ label: 'Jerky', pages: now('jerky'), tone: 'jerky' },
						{ label: 'Slow', pages: now('slow'), tone: 'slow' },
						{ label: 'Too short to tell', pages: smoothness.tooShort, tone: 'left' },
						{ label: 'Unknown', pages: smoothness.unknown, tone: 'unknown' },
					],
					rows: [
						smoothRow('Smooth', (t) => t('smooth')),
						smoothRow('Steady', (t) => t('steady')),
						smoothRow('Jerky', (t) => t('jerky')),
						smoothRow('Slow', (t) => t('slow')),
						smoothRow('Too short to tell', (t) => t('too_short')),
						smoothRow('Unknown', (t) => smoothnessOf(t).unknown),
					],
				},
				{
					title: 'Trouble, of the pages shown',
					rows: [
						ofShown('Quality lowered', 'lowered_once'),
						ofShown('Lowered twice', 'lowered_twice'),
						ofShown('Frozen for 1 s or more', 'frozen_1s'),
						ofShown('Image lost later', 'image_lost'),
					],
				},
			],
		},
		{
			title: 'Time and quiet',
			leads: [ofShown('reached 1 min', 'foreground_60s'), ofShown('had 20 s of quiet time', 'quiet_20s')],
			blocks: [
				{
					title: 'Time in front, of the pages shown',
					rows: ([['10 s', 'foreground_10s'], ['30 s', 'foreground_30s'], ['1 min', 'foreground_60s'], ['1 min 30', 'foreground_90s'], ['2 min', 'foreground_120s'], ['5 min', 'foreground_300s'], ['10 min', 'foreground_600s'], ['30 min', 'foreground_1800s']] as const)
						.map(([label, counter]) => ofShown(label, counter)),
				},
				{
					title: 'Visible, even behind another window',
					rows: [ofShown('30 s', 'visible_30s'), ofShown('1 min', 'visible_60s')],
				},
				{
					title: 'Longest quiet time, of the pages shown',
					note: 'In front, without a gesture. The first 10 s do not count.',
					rows: [ofShown('20 s', 'quiet_20s'), ofShown('1 min', 'quiet_60s'), ofShown('2 min', 'quiet_120s')],
				},
				{
					title: 'Smoothness and time: pages that reached 1 min',
					note: 'A link, not a cause.',
					rows: ['Smooth or steady', 'Jerky or slow'].map((label, i) => row(label, (t) => compared(t)[i])),
				},
			],
		},
		{
			title: 'Gestures',
			leads: [row('had a gesture', (t) => ratio(gestures(t), t('shown'), true)), row('had done something at 30 s, of those that told', (t) => ratio(t('active_at_30s'), t('active_at_30s', 'silent_at_30s')))],
			blocks: [
				{
					title: 'Of the pages shown',
					rows: [ofShown('Turn', 'turn'), ofShown('Zoom', 'zoom'), ofShown('Tilt', 'tilt'), row('Zoomed down to the map', (t) => ratio(t('map_by_zoom'), t('zoom'), true), true)],
				},
				{
					title: 'First gesture, of the pages with one',
					note: 'With the hints shown during the first 30 s.',
					rows: delays.map((delay) => row(FIRST_GESTURE[delay], (t) => ratio(t(delay), gestures(t)))),
				},
				{
					title: 'At 30 s, of the pages that told',
					rows: [row('Something done', (t) => ratio(t('active_at_30s'), t('active_at_30s', 'silent_at_30s'))), row('Nothing done yet', (t) => ratio(t('silent_at_30s'), t('active_at_30s', 'silent_at_30s')))],
				},
				{
					title: 'Both, of the pages with a report',
					rows: [row('Something done and 20 s of quiet', (t) => ratio(t('quiet_with_action'), t('report_received')))],
				},
			],
		},
		{
			title: 'Features',
			leads: [ofShown('used a feature', 'features_1'), ofShown('used 2 or more', 'features_2')],
			blocks: [
				{
					title: 'Tried, of the pages shown. Worked, of the pages that tried',
					rows: (Object.keys(FEATURES) as (keyof typeof FEATURES)[]).map((feature) => ({
						...ofShown(FEATURES[feature], `${feature}_tried`),
						worked: ratio(now(`${feature}_worked`), now(`${feature}_tried`), true),
					})),
				},
				{
					title: 'Of the pages where the list of storms worked',
					rows: [row('Replay started from it', (t) => ratio(t('replay_from_list'), t('recent_storms_worked'), true))],
				},
				{
					title: 'Different features that worked, of the pages shown',
					rows: ([['2 or more', 'features_2'], ['3 or more', 'features_3'], ['4 or more', 'features_4'], ['6 or more', 'features_6']] as const).map(([label, counter]) => ofShown(label, counter)),
				},
				{
					title: 'At 1 min, of the pages that told',
					rows: ([['None', 'no_feature_at_60s'], ['One', 'one_feature_at_60s'], ['Several', 'several_features_at_60s']] as const)
						.map(([label, counter]) => row(label, (t) => ratio(t(counter), t('no_feature_at_60s', 'one_feature_at_60s', 'several_features_at_60s')))),
				},
			],
		},
	];
}

/** How much of what happened the counters saw. */
export function coverageOf(cells: Cell[]): Row[] {
	const t = totalsOf(cells);
	const row = (label: string, n: number, of: number): Row => ({ label, now: ratio(n, of), before: null });
	const { shown } = outcomesOf(t);
	const reported = t('report_received');
	return [
		row('Report received', reported, shown),
		row('Report not received', Math.max(0, shown - reported), shown),
		row('With a smoothness class', smoothnessOf(t).classed, shown),
		row('Observation cut', t('observation_cut'), shown),
	];
}

export interface SliceRow {
	slice: string;
	shown: Ratio;
	failed: Ratio;
	fluid: Ratio;
}

/** Devices or browsers, never both together. */
export const slicesOf = (cells: Cell[], slices: readonly string[]): SliceRow[] =>
	slices
		.map((slice) => {
			const t = totalsOf(cells, slice);
			const opened = Math.max(t('opened'), t('shown', ...failures));
			return { slice, shown: ratio(t('shown'), opened), failed: ratio(t(...failures), opened), fluid: ratio(t('smooth', 'steady'), t('smooth', 'steady', 'jerky', 'slow')) };
		})
		.filter(({ shown }) => shown.of > 0);

export const isComplete = ({ measured, gap }: Day) => measured && gap === null;

const GAPS: Record<string, string> = { full: 'daily budget spent', started: 'collection started', stopped: 'collection stopped', tests: 'tests', outage: 'outage' };
export const gapText = ({ measured, gap }: Day) => (!measured ? 'not measured' : gap === null ? '' : (GAPS[gap] ?? gap));

/** The days left out, neighbours with the same reason together. */
export function leftOut(days: Day[]): { first: string; last: string; why: string }[] {
	const spans: { first: string; last: string; why: string }[] = [];
	let previous = '';
	for (const day of days) {
		const why = gapText(day);
		const open = spans.at(-1);
		if (why && open && why === previous) open.last = day.day;
		else if (why) spans.push({ first: day.day, last: day.day, why });
		previous = why;
	}
	return spans;
}

const FORMAT = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const MONTH = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
export const dayText = (day: string) => FORMAT.format(Date.parse(day));
export const monthText = (month: string) => MONTH.format(Date.parse(`${month}-01`));
export const spanText = (first: string, last: string) => (first === last ? dayText(first) : `${dayText(first)} to ${dayText(last)}`);

/** Plain text for the monthly record of #536. */
export function recordOf(period: string, cells: Cell[]): string {
	const t = totalsOf(cells);
	const { opened, shown, failed, left, unknown } = outcomesOf(t);
	const line = (label: string, value: Ratio) => `${label}: ${[countText(value), shareText(value)].filter(Boolean).join(', ')}`;
	const seen = (label: string, counter: Counter) => line(label, ratio(t(counter), shown, true));
	const at60 = t('no_feature_at_60s', 'one_feature_at_60s', 'several_features_at_60s');
	return [
		`Globe pages, ${period}`,
		`Opened: ${opened} (${shown} shown, ${failed} failed, ${left} left while loading, ${unknown} unknown)`,
		line('Smooth or steady, of the pages with a class', ratio(t('smooth', 'steady'), t('smooth', 'steady', 'jerky', 'slow'))),
		seen('Reached 1 min', 'foreground_60s'),
		seen('Reached 5 min', 'foreground_300s'),
		seen('20 s of quiet time', 'quiet_20s'),
		seen('Turn', 'turn'),
		seen('Zoom', 'zoom'),
		seen('Tilt', 'tilt'),
		seen('Used a feature', 'features_1'),
		line('Several features at 1 min', ratio(t('several_features_at_60s'), at60)),
		line('Report received', ratio(t('report_received'), shown)),
	].join('\n');
}
