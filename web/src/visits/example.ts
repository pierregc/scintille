/** Invented pages, to look at the private page before the collection starts. Always the same ones. */
import { BROWSERS, DEVICES } from './device';
import { type Counter, POSITIONS, TECHNICAL_END } from './dictionary';
import { addDays, type Cell, type Day, type Month } from './read';
import { DAYS_KEPT } from './store';
import { FEATURES } from './report';

/** Repeatable numbers from 0 to 1 (mulberry32). */
function dice(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
	};
}

/** The counters of one invented page. */
function page(random: () => number, phone: boolean): Counter[] {
	const said: Counter[] = ['opened'];
	const chance = (probability: number) => random() < probability;
	const fate = random();
	if (fate < 0.03) return [...said, chance(0.6) ? 'failed_webgl' : 'failed_textures'];
	if (fate < 0.08) return [...said, chance(0.7) ? 'left_under_10s' : 'left_over_10s'];
	if (fate < 0.11) return said;
	said.push('shown', phone ? 'start_medium' : 'start_high');
	const wait = 1 + random() ** 2 * 12;
	for (const seconds of [2, 4, 8] as const) if (wait > seconds) said.push(`first_image_over_${seconds}s`);
	const time = 6 * (1 / (1 - random() * 0.995)) ** 1.15;
	const lost = chance(0.15);
	const reached = lost ? time * 0.6 : time;
	for (const seconds of [10, 30, 60, 90, 120, 300, 600, 1800] as const) if (reached >= seconds) said.push(`foreground_${seconds}s`);
	for (const seconds of [30, 60] as const) if (reached * 1.2 >= seconds) said.push(`visible_${seconds}s`);
	if (phone && chance(0.35)) said.push('lowered_once', ...(chance(0.3) ? (['lowered_twice'] as const) : []));
	if (chance(phone ? 0.12 : 0.04)) said.push('frozen_1s');
	const draw = random() + (phone ? 0.22 : 0);
	const fluid = draw < 0.85;
	if (reached >= 13) said.push(draw < 0.55 ? 'smooth' : fluid ? 'steady' : draw < 1.05 ? 'jerky' : 'slow');
	else if (!lost) said.push('too_short');
	if (reached >= 60 && reached >= 13) said.push(fluid ? 'fluid_60s' : 'rough_60s');

	const first = random() ** 1.6 * 70;
	const moved = first < reached && chance(0.85);
	if (moved) {
		said.push(first < 5 ? 'first_gesture_0_5s' : first < 15 ? 'first_gesture_5_15s' : first < 30 ? 'first_gesture_15_30s' : first < 60 ? 'first_gesture_30_60s' : 'first_gesture_60s');
		const turned = chance(0.8);
		if (turned) said.push('turn');
		if (!turned || chance(0.6)) said.push('zoom', ...(chance(0.25) ? (['map_by_zoom'] as const) : []));
		if (chance(0.12)) said.push('tilt');
	}
	if (reached >= 30) said.push(moved && first < 30 ? 'active_at_30s' : 'silent_at_30s');
	const quiet = moved ? (reached - first) * random() : reached - 10;
	for (const seconds of [20, 60, 120] as const) if (quiet >= seconds) said.push(`quiet_${seconds}s`);

	let worked = 0;
	for (const [i, feature] of (Object.keys(FEATURES) as (keyof typeof FEATURES)[]).entries()) {
		if (!chance([0.3, 0.32, 0.08, 0.1, 0.14, 0.22, 0.1, 0.05, 0.12][i] * Math.min(1, reached / 45))) continue;
		said.push(`${feature}_tried`);
		if (!chance(0.88)) continue;
		said.push(`${feature}_worked`);
		worked++;
		if (feature === 'recent_storms' && chance(0.6)) said.push('replay_from_list');
	}
	for (const count of [1, 2, 3, 4, 6] as const) if (worked >= count) said.push(`features_${count}`);
	if (reached >= 60) said.push(worked === 0 ? 'no_feature_at_60s' : worked === 1 ? 'one_feature_at_60s' : 'several_features_at_60s');
	if (!lost) {
		said.push('report_received');
		if (moved && quiet >= 20) said.push('quiet_with_action');
		if (chance(0.04)) said.push('observation_cut');
	}
	return said;
}

/** The cells `count` invented pages leave, as the Worker would store them. */
export function examplePages(seed: number, count: number): Cell[] {
	const random = dice(seed);
	const cells = new Map<string, Cell>();
	for (let i = 0; i < count; i++) {
		const phone = random() < 0.55;
		const device: (typeof DEVICES)[number] = phone ? 'phone' : random() < 0.1 ? 'tablet' : 'computer';
		const browser: (typeof BROWSERS)[number] = random() < 0.6 ? 'chrome' : random() < 0.7 ? 'safari' : phone ? 'samsung' : 'firefox';
		for (const counter of page(random, phone)) {
			const position = POSITIONS[counter];
			const slices = position > TECHNICAL_END ? [''] : [device, browser];
			for (const slice of slices) {
				const key = `${position} ${slice}`;
				const cell = cells.get(key);
				if (cell) cell[2]++;
				else cells.set(key, [position, slice, 1]);
			}
		}
	}
	return [...cells.values()];
}

const seedOf = (text: string) => Date.parse(text) / 86_400_000;

export function exampleDays(first: string, last: string, today: string): Day[] {
	const days: Day[] = [];
	for (let day = first; day <= last; day = addDays(day, 1)) {
		const seed = seedOf(day);
		const age = seedOf(today) - seed;
		days.push({
			day,
			measured: true,
			gap: age === 9 ? 'outage' : null,
			cells: examplePages(seed, age === 0 ? 2 : 2 + Math.floor(dice(seed * 7)() * 8)),
			deploys: age === 4 || age === 17 ? ['0000000'] : [],
		});
	}
	return days;
}

export function exampleMonths(today: string): Month[] {
	const last = new Date(Date.parse(addDays(today, -DAYS_KEPT - 1)));
	return [0, 1, 2].map((back) => {
		const month = new Date(Date.UTC(last.getUTCFullYear(), last.getUTCMonth() - back, 1)).toISOString().slice(0, 7);
		const completeDays = back === 0 ? last.getUTCDate() : 28;
		return { month, completeDays, cells: examplePages(seedOf(`${month}-01`), completeDays * 5) };
	});
}
