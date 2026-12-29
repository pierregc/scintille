import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GlobeApp } from '../globe/app';
import { ASKED, asked, type Asked } from './asked';

let said: Asked[];
beforeEach(() => {
	said = [];
	vi.stubEnv('PUBLIC_VISITS', '1');
	vi.stubGlobal('window', new EventTarget());
	window.addEventListener(ASKED, (event) => said.push((event as CustomEvent<Asked>).detail));
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

const fake = <K extends keyof GlobeApp>(parts: Record<K, unknown>) => parts as unknown as Pick<GlobeApp, K>;
const names = () => said.map(([name]) => name);
const works = (i = 0) => said[i][1]?.();

describe('features asked by hand', () => {
	it('says nothing when the build does not count visits', () => {
		vi.stubEnv('PUBLIC_VISITS', '');
		asked.liveStorm(true);
		expect(said).toEqual([]);
	});

	it('live storm: works when the tap selects one', () => {
		asked.liveStorm(false);
		asked.liveStorm(true);
		expect(names()).toEqual(['live_storm', 'live_storm']);
		expect([works(0), works(1)]).toEqual([false, true]);
	});

	it('recent storms: works once storms are listed, and a replay from there is one fact', () => {
		let listed = false;
		asked.recentStorms(() => listed);
		expect(works()).toBe(false);
		listed = true;
		expect(works()).toBe(true);
		asked.replayFromList();
		expect(said[1]).toEqual(['replay_from_list']);
	});

	it('follow: asked on an available storm only', () => {
		const app = (focus: object, loading: string | null = null) => fake({ focus: { subject: {}, live: null, following: false, ...focus }, replay: { state: { loading } } });
		asked.follow(app({ subject: null }));
		asked.follow(app({ live: { end: { reason: 'expired' } } }));
		asked.follow(app({}, 'storm'));
		expect(said).toEqual([]);
		const live = app({});
		asked.follow(live);
		expect(names()).toEqual(['follow']);
		expect(works()).toBe(false);
		Object.assign(live.focus, { following: true });
		expect(works()).toBe(true);
	});

	it('horizon: works when the view is reached', () => {
		asked.horizon(fake({ focus: { subject: null } }));
		expect(said).toEqual([]);
		const app = fake({ focus: { subject: {}, onHorizon: false } });
		asked.horizon(app);
		expect(works()).toBe(false);
		Object.assign(app.focus, { onHorizon: true });
		expect(works()).toBe(true);
	});

	it('past: works in the period asked, once it has data', () => {
		const state = { selected: null as object | null, loading: null as string | null };
		const clock = { mode: 'replay', time: () => 5 };
		let data = false;
		const app = fake({ clock, replay: { state }, hasData: () => data });
		asked.past(app);
		expect(works()).toBe(false);
		data = true;
		expect(works()).toBe(true);
		clock.mode = 'live';
		expect(works()).toBe(false);
	});

	it('past: a storm opened from the list later does not answer for it', () => {
		const state = { selected: null as object | null, loading: null as string | null };
		const app = fake({ clock: { mode: 'replay', time: () => 5 }, replay: { state }, hasData: () => true });
		asked.past(app);
		state.selected = { storm: { slug: 'orlando' } };
		expect(works()).toBe(false);
		asked.past(app, 'orlando');
		state.loading = 'orlando';
		expect(works(1)).toBe(false);
		state.loading = null;
		expect(works(1)).toBe(true);
	});

	it('wind: turned on or changed, never turned off or chosen again', () => {
		const wind = { look: 'jet' as string | null };
		let shown = true;
		const app = fake({ wind, windShown: () => shown });
		asked.wind(app, 'jet');
		asked.wind(app, null);
		expect(said).toEqual([]);
		asked.wind(app, 'surface');
		expect(works()).toBe(false);
		wind.look = 'surface';
		expect(works()).toBe(true);
		shown = false;
		expect(works()).toBe(false);
	});

	it('clouds: drawn when turned on, gone when turned off', () => {
		const clouds = { visible: true, mesh: { visible: false } };
		asked.clouds(fake({ clouds }), true);
		expect(works()).toBe(false);
		clouds.mesh.visible = true;
		expect(works()).toBe(true);
		asked.clouds(fake({ clouds }), false);
		expect(works(1)).toBe(false);
		clouds.visible = clouds.mesh.visible = false;
		expect(works(1)).toBe(true);
	});

	it('trails: another duration', () => {
		const lightning = { displayMinutes: 10 };
		asked.trails(fake({ lightning }), 10);
		expect(said).toEqual([]);
		asked.trails(fake({ lightning }), 30);
		expect(works()).toBe(false);
		lightning.displayMinutes = 30;
		expect(works()).toBe(true);
	});

	it('sound: audio runs with the level asked', () => {
		const sound = { running: false, levels: { music: 0.6, flashes: 0.8 } };
		asked.sound(fake({ sound }));
		asked.sound(fake({ sound }), { music: 0.2 });
		expect([works(0), works(1)]).toEqual([false, false]);
		sound.running = true;
		expect([works(0), works(1)]).toEqual([true, false]);
		sound.levels.music = 0.2;
		expect(works(1)).toBe(true);
	});
});
