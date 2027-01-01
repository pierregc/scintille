import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CameraProbe } from '../globe/app';
import type { QualityTier } from '../globe/quality';
import { ASKED, type Asked, type Feature } from './asked';
import { type Counter, POSITIONS } from './dictionary';
import { MAX_BATCHES, MAX_BYTES, parseMessage } from './message';
import { Visit } from './page';

const names = Object.keys(POSITIONS) as Counter[];
const storage = new Map<string, string>();
let page: EventTarget & { hidden: boolean; hasFocus: () => boolean; querySelector: () => typeof list };
let canvas: HTMLCanvasElement;
let contextLost: boolean;
let requests: { init: RequestInit; body: string }[];
let answer: () => Promise<{ status: number }>;
let focused: boolean;
let touchScreen: boolean;
let camera: CameraProbe;
let list: { open: boolean };

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['performance', 'Date', 'setTimeout'], now: Date.parse('2026-12-29T18:00:00Z') });
	storage.clear();
	focused = true;
	touchScreen = false;
	contextLost = false;
	camera = { lat: 10, lon: 20, altitude: 9000, tilt: 0, heading: 0, flying: false, inMapRange: false };
	list = { open: false };
	requests = [];
	answer = async () => ({ status: 204 });
	page = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => focused, querySelector: () => list });
	canvas = Object.assign(new EventTarget(), { getContext: () => ({ isContextLost: () => contextLost }) }) as unknown as HTMLCanvasElement;
	vi.stubGlobal('document', page);
	vi.stubGlobal('window', new EventTarget());
	vi.stubGlobal('navigator', {});
	vi.stubGlobal('matchMedia', () => ({ matches: touchScreen }));
	vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null });
	vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => {
		requests.push({ init, body: init.body as string });
		return answer();
	}));
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const open = async () => {
	const visit = new Visit(canvas, performance.now(), () => ({ ...camera }));
	await wait(0);
	return visit;
};
/** The facts of each message, by position, read as the Worker does. */
const messages = () => requests.map(({ body }) => parseMessage(body, Date.now())?.batches.map(({ positions }) => positions.map((position) => names[position])) ?? 'refused');
const said = () => messages().flat(2);
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const lookAway = (hidden: boolean) => {
	page.hidden = hidden;
	page.dispatchEvent(new Event('visibilitychange'));
};
const focus = (on: boolean) => {
	focused = on;
	window.dispatchEvent(new Event(on ? 'focus' : 'blur'));
};

/** Draws a frame every `every` ms for `ms`. */
async function draw(visit: Visit, ms: number, { every = 1000 / 60, tier = 'high' as QualityTier, earth = true, globe = 1, fps = 60 } = {}) {
	const frames = Math.round(ms / every);
	for (let i = 0; i < frames; i++) {
		vi.advanceTimersByTime(every);
		visit.frame(performance.now(), earth, tier, globe, fps);
	}
	await wait(0);
}
/** Two frames with the Earth: the globe is shown. */
const show = (visit: Visit) => draw(visit, 34, { every: 17 });

describe('display', () => {
	it('needs the Earth, one more frame and a context that holds', async () => {
		const visit = await open();
		await draw(visit, 1000, { earth: false });
		visit.frame(performance.now(), true, 'high', 1);
		expect(messages()).toEqual([[['opened']]]);
		contextLost = true;
		await draw(visit, 100);
		expect(said()).toEqual(['opened']);
		contextLost = false;
		await draw(visit, 17, { every: 17 });
		expect(messages()[1]).toEqual([['shown', 'start_high']]);
	});

	it('counts the visible waiting by steps', async () => {
		const visit = await open();
		await wait(5000);
		await show(visit);
		expect(messages()[1]).toEqual([['shown', 'first_image_over_2s', 'first_image_over_4s', 'start_high']]);
	});

	it('gives one result, whatever follows', async () => {
		for (const cause of ['webgl', 'code', 'start', 'textures'] as const) {
			requests = [];
			const visit = await open();
			visit.failed(cause);
			visit.failed('code');
			canvas.dispatchEvent(new Event('webglcontextlost'));
			await show(visit);
			expect(said()).toEqual(['opened', `failed_${cause}`]);
			visit.leave();
		}
	});

	it('tells a context lost before the image from one lost after', async () => {
		const early = await open();
		canvas.dispatchEvent(new Event('webglcontextlost'));
		expect(said()).toEqual(['opened', 'failed_context']);
		early.leave();

		requests = [];
		const late = await open();
		await show(late);
		canvas.dispatchEvent(new Event('webglcontextlost'));
		await draw(late, 40_000);
		late.leave();
		expect(said()).toEqual(['opened', 'shown', 'start_high', 'image_lost', 'too_short', 'report_received']);
	});

	it('counts a page hidden while loading as left, then as back', async () => {
		const quick = await open();
		await wait(4000);
		lookAway(true);
		await wait(60_000);
		lookAway(false);
		await wait(1000);
		lookAway(true);
		lookAway(false);
		await show(quick);
		expect(messages()).toEqual([[['opened']], [['left_under_10s']], [['shown', 'back_under_10s', 'first_image_over_2s', 'first_image_over_4s', 'start_high']]]);
		quick.leave();

		requests = [];
		const slow = await open();
		await wait(12_000);
		lookAway(true);
		await wait(0);
		slow.failed('textures');
		expect(said()).toEqual(['opened', 'left_over_10s', 'failed_textures', 'back_over_10s']);
	});

	it('says nothing of a page nobody looked at, until someone does', async () => {
		page.hidden = true;
		const visit = await open();
		visit.failed('webgl');
		expect(requests).toEqual([]);
		lookAway(false);
		expect(messages()).toEqual([[['opened', 'failed_webgl']]]);
	});

	it('sends once when the page is hidden, then left', async () => {
		const visit = await open();
		await show(visit);
		await draw(visit, 5000);
		lookAway(true);
		visit.leave();
		lookAway(true);
		expect(messages()).toEqual([[['opened']], [['shown', 'start_high']], [['too_short', 'report_received']]]);
	});
});

describe('smoothness', () => {
	const classOf = async (run: (visit: Visit) => Promise<void>) => {
		requests = [];
		const visit = await open();
		await show(visit);
		await run(visit);
		visit.leave();
		return said().filter((fact) => POSITIONS[fact as Counter] >= POSITIONS.smooth && POSITIONS[fact as Counter] <= POSITIONS.frozen_1s && fact !== 'start_high');
	};

	it('classes the frames of 30 s', async () => {
		expect(await classOf((visit) => draw(visit, 31_000))).toEqual(['smooth']);
		expect(await classOf((visit) => draw(visit, 31_000, { every: 1000 / 30 }))).toEqual(['steady']);
		expect(await classOf((visit) => draw(visit, 31_000, { every: 1000 / 20 }))).toEqual(['slow']);
		expect(await classOf(async (visit) => {
			for (let i = 0; i < 200; i++) {
				await draw(visit, 134, { every: 1000 / 60 });
				await draw(visit, 60, { every: 60 });
			}
		})).toEqual(['jerky']);
	});

	it('expects 30 frames a second of a globe at rest', async () => {
		expect(await classOf((visit) => draw(visit, 31_000, { every: 1000 / 30, fps: 30 }))).toEqual(['smooth']);
		expect(await classOf((visit) => draw(visit, 31_000, { every: 1000 / 15, fps: 30 }))).toEqual(['slow']);
	});

	it('classes a page left early from 10 s of usable frames', async () => {
		expect(await classOf((visit) => draw(visit, 12_500))).toEqual(['too_short']);
		expect(await classOf((visit) => draw(visit, 13_500))).toEqual(['smooth']);
	});

	it('leaves out what follows each quality change, and still counts both', async () => {
		expect(await classOf(async (visit) => {
			await draw(visit, 4000);
			await draw(visit, 3000, { tier: 'medium' });
			await draw(visit, 8000, { tier: 'low' });
		})).toEqual(['too_short', 'lowered_once', 'lowered_twice']);
	});

	it('leaves out the map, a window without the focus and long gaps', async () => {
		expect(await classOf(async (visit) => {
			await draw(visit, 8000);
			await draw(visit, 15_000, { globe: 0, every: 100 });
			await draw(visit, 1000, { globe: 0.5, every: 100 });
			await draw(visit, 4000);
		})).toEqual(['too_short']);
		expect(await classOf(async (visit) => {
			await draw(visit, 8000);
			focus(false);
			await draw(visit, 60_000, { every: 100 });
			focus(true);
			await draw(visit, 4000);
		})).toEqual(['too_short']);
		expect(await classOf(async (visit) => {
			await draw(visit, 8000);
			await draw(visit, 10_000, { every: 10_000 });
			await draw(visit, 4000);
		})).toEqual(['too_short']);
	});

	it('counts what happened before the image, once it is shown', async () => {
		const visit = await open();
		await draw(visit, 100, { earth: false });
		await draw(visit, 1400, { earth: false, every: 1400 });
		await draw(visit, 100, { earth: false, tier: 'medium' });
		expect(said()).toEqual(['opened']);
		await draw(visit, 34, { every: 17, tier: 'medium' });
		expect(said()).toEqual(['opened', 'shown', 'start_high', 'lowered_once', 'frozen_1s']);
	});

	it('does not take a hidden page for a freeze', async () => {
		const visit = await open();
		await show(visit);
		lookAway(true);
		await wait(3000);
		lookAway(false);
		await draw(visit, 100);
		visit.leave();
		expect(said()).toEqual(['opened', 'shown', 'start_high', 'too_short', 'report_received']);
	});
});

const touch = (type: string, init: Record<string, unknown> = {}) => {
	const event = new Event(type, { cancelable: true });
	const own = { target: canvas, pointerId: 1, button: 0, ctrlKey: false, clientX: 0, clientY: 0, ...init };
	for (const [key, value] of Object.entries(own)) Object.defineProperty(event, key, { value });
	if (init.handled) event.preventDefault();
	window.dispatchEvent(event);
};
/** Something with this selector on the page. */
const control = (selector: string) => ({ closest: (selectors: string) => (selectors.split(', ').includes(selector) ? {} : null) });
const drag = (change: Partial<CameraProbe>, { dx = 30, dy = 0, ...init }: { dx?: number; dy?: number; button?: number; ctrlKey?: boolean } = {}) => {
	touch('pointerdown', init);
	Object.assign(camera, change);
	touch('pointermove', { clientX: dx, clientY: dy, ...init });
	touch('pointerup', { clientX: dx, clientY: dy, ...init });
};
const wheel = (change: Partial<CameraProbe>) => {
	touch('wheel');
	Object.assign(camera, change);
};
const press = () => touch('click', { target: control('button') });
const at = (fact: string) => POSITIONS[fact as Counter];
const engagement = () => [...new Set(said())].filter((fact) => at(fact) >= POSITIONS.foreground_10s).sort((a, b) => at(a) - at(b));
const counters = (...facts: Counter[]) => facts.sort((a, b) => at(a) - at(b));
/** Frames of 100 ms fall exactly on whole seconds. */
const watch = (visit: Visit, seconds: number, options = {}) => draw(visit, seconds * 1000, { every: 100, ...options });
const start = async () => {
	const visit = await open();
	await show(visit);
	return visit;
};

describe('time and quiet', () => {
	it('tells a busy visit of 97 s in 5 messages, without an exact time', async () => {
		const visit = await start();
		await watch(visit, 12);
		drag({ lon: 40 });
		await watch(visit, 12);
		wheel({ altitude: 8000 });
		await watch(visit, 14);
		press();
		await watch(visit, 14);
		touch('pointerdown');
		touch('pointerup');
		await watch(visit, 45);
		visit.leave();
		expect(requests).toHaveLength(5);
		expect(engagement()).toEqual(counters(
			'foreground_10s', 'turn', 'first_gesture_5_15s', 'zoom', 'foreground_30s', 'visible_30s', 'active_at_30s',
			'visible_60s', 'foreground_60s', 'no_feature_at_60s', 'rough_60s',
			'foreground_90s', 'quiet_20s', 'report_received', 'quiet_with_action'
		));
		for (const { body } of requests) expect(Object.keys(JSON.parse(body))).toEqual(['v', 'd', 'b']);
	});

	it('tells a visit of 97 s without touching anything', async () => {
		const visit = await start();
		await watch(visit, 97);
		visit.leave();
		expect(engagement()).toEqual(counters(
			'foreground_10s', 'visible_30s', 'foreground_30s', 'quiet_20s', 'silent_at_30s',
			'visible_60s', 'foreground_60s', 'no_feature_at_60s', 'rough_60s', 'quiet_60s', 'foreground_90s', 'report_received'
		));
	});

	it('leaves out hidden time and starts the quiet time again', async () => {
		const visit = await start();
		await watch(visit, 20);
		lookAway(true);
		await wait(60_000);
		lookAway(false);
		await watch(visit, 10.1);
		visit.leave();
		expect(said().filter((fact) => fact === 'opened')).toHaveLength(1);
		expect(engagement()).toEqual(counters('foreground_10s', 'report_received', 'visible_30s', 'foreground_30s', 'silent_at_30s'));
	});

	it('counts a touch screen without the focus: in-app browsers of the iPhone only have it after a touch', async () => {
		touchScreen = true;
		focused = false;
		const visit = await open();
		await show(visit);
		await draw(visit, 31_000);
		expect(said()).toEqual(expect.arrayContaining(['foreground_30s', 'quiet_20s', 'silent_at_30s', 'smooth']));
	});

	it('counts a window without the focus as visible only', async () => {
		const visit = await start();
		await watch(visit, 20);
		focus(false);
		await watch(visit, 40);
		focus(true);
		await watch(visit, 19);
		visit.leave();
		expect(engagement()).toEqual(counters('foreground_10s', 'visible_30s', 'visible_60s', 'foreground_30s', 'silent_at_30s', 'report_received'));
	});

	it('needs 30 s without touching after a turn', async () => {
		for (const [seconds, quiet] of [[29, false], [30, true]] as const) {
			requests = [];
			const visit = await start();
			await watch(visit, 5);
			drag({ lon: camera.lon + 20 });
			await watch(visit, seconds);
			visit.leave();
			expect(said().includes('quiet_20s')).toBe(quiet);
			expect(said().includes('quiet_with_action')).toBe(quiet);
		}
	});

	it('judges quiet with an action once, when first hidden', async () => {
		const visit = await start();
		await watch(visit, 35);
		lookAway(true);
		lookAway(false);
		press();
		await watch(visit, 35);
		visit.leave();
		expect(said()).toContain('quiet_20s');
		expect(said()).not.toContain('quiet_with_action');
	});

	it('does not take a held globe for quiet', async () => {
		const visit = await start();
		touch('pointerdown');
		await watch(visit, 60);
		touch('pointerup');
		await watch(visit, 29);
		expect(said()).not.toContain('quiet_20s');
		await watch(visit, 40);
		visit.leave();
		expect(said()).toContain('quiet_20s');
	});

	it('adds no quiet time while the storm list is open', async () => {
		const visit = await start();
		await watch(visit, 25);
		list.open = true;
		await watch(visit, 60);
		list.open = false;
		await watch(visit, 29);
		lookAway(true);
		expect(said()).toContain('foreground_90s');
		expect(said()).not.toContain('quiet_20s');
		lookAway(false);
		await watch(visit, 31);
		visit.leave();
		expect(said()).toContain('quiet_20s');
	});

	it('puts a first action at exactly 30 s after the silence', async () => {
		const visit = await start();
		await watch(visit, 29.9);
		await wait(100);
		drag({ lon: 60 });
		await watch(visit, 2);
		visit.leave();
		expect(said()).toEqual(expect.arrayContaining(['silent_at_30s', 'first_gesture_30_60s']));

		requests = [];
		const early = await start();
		await watch(early, 29.9);
		await wait(99);
		drag({ lon: 80 });
		await watch(early, 2);
		early.leave();
		expect(said()).toEqual(expect.arrayContaining(['active_at_30s', 'first_gesture_15_30s']));
	});

	it('credits nothing over a long gap and says so once', async () => {
		const visit = await start();
		await watch(visit, 25);
		await draw(visit, 20_000, { every: 10_000 });
		await watch(visit, 4);
		visit.leave();
		expect(engagement()).toEqual(counters('foreground_10s', 'observation_cut', 'report_received'));
	});

	it('ends after 30 min in the foreground, or 2 h after the opening', async () => {
		const long = await start();
		await watch(long, 1801);
		const sent = requests.length;
		press();
		await watch(long, 100);
		long.leave();
		expect(requests).toHaveLength(sent);
		expect(said()).toEqual(expect.arrayContaining(['foreground_1800s', 'quiet_120s', 'report_received']));
		expect(said()).not.toContain('observation_cut');

		requests = [];
		const aside = await start();
		focus(false);
		await draw(aside, 7_200_000, { every: 1000 });
		expect(said()).toEqual(expect.arrayContaining(['visible_60s', 'observation_cut', 'report_received']));
		expect(said()).not.toContain('foreground_10s');
		focused = true;
		aside.leave();
	});

	it('compares the pages with a smoothness class that reach 60 s', async () => {
		for (const [every, expected] of [[1000 / 60, 'fluid_60s'], [100, 'rough_60s']] as const) {
			requests = [];
			const visit = await start();
			await draw(visit, 20_000, { every });
			lookAway(true);
			lookAway(false);
			expect(said()).not.toContain(expected);
			await draw(visit, 41_000, { every });
			visit.leave();
			expect(said()).toContain(expected);
		}
		requests = [];
		const short = await start();
		await watch(short, 5);
		lookAway(true);
		lookAway(false);
		await watch(short, 60);
		short.leave();
		expect(said().filter((fact) => fact === 'fluid_60s' || fact === 'rough_60s')).toEqual([]);
	});
});

describe('actions', () => {
	const after = async (run: (visit: Visit) => unknown) => {
		requests = [];
		const visit = await start();
		await watch(visit, 2);
		await run(visit);
		await watch(visit, 29);
		visit.leave();
		return said();
	};

	it('takes commands from the mouse, touch or the keyboard for actions, not for gestures', async () => {
		for (const command of [
			press,
			() => touch('input', { target: control('input') }),
			() => touch('pointerdown', { target: control('[role=slider]') }),
			() => touch('keydown', { target: control('button'), handled: true }),
			() => touch('keydown', { key: 'Escape' }),
			() => { touch('pointerdown'); touch('pointerup'); },
		]) {
			const facts = await after(command);
			expect(facts).toContain('active_at_30s');
			expect(facts.filter((fact) => /gesture|^turn|^zoom|^tilt/.test(fact))).toEqual([]);
		}
	});

	it('ignores a pointer passing by, a press beside the controls and other keys', async () => {
		for (const nothing of [
			() => touch('pointermove', { clientX: 200 }),
			() => touch('click', { target: control('p') }),
			() => touch('keydown', { key: 'Tab' }),
			() => touch('wheel', { target: control('ul') }),
		]) expect(await after(nothing)).toEqual(expect.arrayContaining(['silent_at_30s', 'quiet_20s']));
	});

	it('takes a right press for nothing until it moves', async () => {
		const facts = await after(async (visit) => {
			touch('pointerdown', { button: 2 });
			await watch(visit, 0.2);
			touch('pointerup', { button: 2 });
		});
		expect(facts).toEqual(expect.arrayContaining(['silent_at_30s', 'quiet_20s']));
	});

	it('ignores what happens before the image', async () => {
		requests = [];
		const visit = await open();
		press();
		wheel({ altitude: 5000 });
		await show(visit);
		await watch(visit, 31);
		visit.leave();
		expect(said()).toContain('silent_at_30s');
		expect(said()).not.toContain('zoom');
	});

	it('says map reached only after a zoom by hand', async () => {
		const down = { altitude: 450, inMapRange: true };
		const map = (visit: Visit) => watch(visit, 1, { globe: 0 });
		const reset = () => Object.assign(camera, { altitude: 9000, inMapRange: false, flying: false });

		expect(await after(async (visit) => { wheel(down); await watch(visit, 3); await map(visit); })).toEqual(expect.arrayContaining(['zoom', 'map_by_zoom']));
		// A shared link opens close to the ground, then the visitor zooms.
		expect(await after(async (visit) => { wheel({ altitude: 300 }); await watch(visit, 1); await map(visit); })).not.toContain('map_by_zoom');
		reset();
		// A flight takes over from the zoom.
		expect(await after(async (visit) => {
			wheel({ altitude: 5000 });
			await watch(visit, 0.1);
			press();
			camera.flying = true;
			await watch(visit, 1);
			Object.assign(camera, down);
			await map(visit);
			camera.flying = false;
			await map(visit);
		})).not.toContain('map_by_zoom');
		reset();
		// Zoomed in, then flown away and back before the map came.
		expect(await after(async (visit) => {
			wheel(down);
			await watch(visit, 1);
			camera.flying = true;
			await watch(visit, 1);
			camera.flying = false;
			await map(visit);
		})).not.toContain('map_by_zoom');
	});
});

describe('sending', () => {
	it('never passes 13 messages, each with its own token and no exact time', async () => {
		answer = async () => ({ status: 503 });
		const visit = await open();
		await show(visit);
		for (let i = 0; i < 40; i++) {
			await draw(visit, 50_000, { every: 500 });
			lookAway(true);
			await wait(0);
			lookAway(false);
		}
		visit.leave();
		expect(requests.length).toBe(13);
		expect(requests.length).toBeLessThanOrEqual(MAX_BATCHES);
		expect(messages()).not.toContain('refused');
		const tokens = JSON.parse(requests[12].body).b.map(([token]: [string]) => token);
		expect(new Set(tokens).size).toBe(tokens.length);
		for (const { body } of requests) {
			expect(body.length).toBeLessThan(MAX_BYTES);
			expect(Object.keys(JSON.parse(body))).toEqual(['v', 'd', 'b']);
		}
	});

	it('keeps the day of the opening past midnight', async () => {
		vi.setSystemTime(Date.parse('2026-12-29T23:59:59Z'));
		const visit = await open();
		await wait(5000);
		await show(visit);
		expect(requests.map(({ body }) => JSON.parse(body).d)).toEqual(['2026-12-29', '2026-12-29']);
	});

	it('sends a message without an answer again with the next one, unchanged', async () => {
		answer = async () => { throw new Error('offline'); };
		const visit = await open();
		await wait(0);
		answer = async () => ({ status: 503 });
		await show(visit);
		answer = async () => ({ status: 204 });
		lookAway(true);
		await wait(0);
		expect(messages()[2]).toEqual([['opened'], ['shown', 'start_high'], ['too_short', 'report_received']]);
		expect(JSON.parse(requests[2].body).b.slice(0, 2)).toEqual(JSON.parse(requests[1].body).b);
		lookAway(false);
		lookAway(true);
		expect(requests).toHaveLength(3);
	});

	it('goes on when the route never answers', async () => {
		answer = () => new Promise(() => {});
		const visit = await open();
		await show(visit);
		visit.leave();
		expect(messages()[2]).toEqual([['opened'], ['shown', 'start_high'], ['too_short', 'report_received']]);
	});

	it('stops for good after 400, 403 or 429', async () => {
		for (const status of [400, 403, 429]) {
			requests = [];
			answer = async () => ({ status });
			const visit = await open();
			await wait(0);
			await show(visit);
			visit.leave();
			expect(requests).toHaveLength(1);
		}
	});

	it('stops when the visitor refuses in another tab', async () => {
		const visit = await open();
		storage.set('scintille.visits', 'refused');
		await show(visit);
		visit.leave();
		expect(said()).toEqual(['opened']);
	});

	it('carries neither cookies nor the address of the page', async () => {
		await open();
		expect(fetch).toHaveBeenCalledWith('/api/visit', expect.anything());
		expect(requests[0].init).toMatchObject({ method: 'POST', keepalive: true, credentials: 'omit', referrerPolicy: 'no-referrer' });
		// Without it, `no-referrer` would send `Origin: null` and the Worker would refuse.
		expect(requests[0].init.mode).toBeUndefined();
	});
});

describe('features', () => {
	const ask = (...detail: Asked) => window.dispatchEvent(new CustomEvent(ASKED, { detail }));
	const yes = () => true;
	const features: Feature[] = ['live_storm', 'recent_storms', 'follow', 'horizon', 'past', 'wind', 'clouds', 'trails', 'sound'];
	const leave = async (visit: Visit) => {
		visit.leave();
		await wait(0);
	};
	const about = (words: RegExp) => said().filter((name) => words.test(name));

	it('counts wind turned on five times as one tried and one that worked', async () => {
		const visit = await open();
		await show(visit);
		for (let i = 0; i < 5; i++) {
			ask('wind', yes);
			await draw(visit, 100);
		}
		await leave(visit);
		expect(about(/wind|feature/)).toEqual(['wind_tried', 'wind_worked', 'features_1']);
	});

	it('waits for the result, and only that of the latest request', async () => {
		const visit = await open();
		await show(visit);
		let first = false;
		let second = false;
		ask('wind', () => first);
		await draw(visit, 100);
		ask('wind', () => second);
		first = true;
		await draw(visit, 100);
		lookAway(true);
		expect(about(/wind/)).toEqual(['wind_tried']);
		lookAway(false);
		second = true;
		await draw(visit, 100);
		await leave(visit);
		expect(about(/wind/)).toEqual(['wind_tried', 'wind_worked']);
	});

	it('counts a feature asked before the first image once the globe is shown', async () => {
		const visit = await open();
		ask('clouds', yes);
		expect(about(/clouds/)).toEqual([]);
		await show(visit);
		await draw(visit, 100);
		await leave(visit);
		expect(about(/clouds/)).toEqual(['clouds_tried', 'clouds_worked']);
	});

	it('says how many features worked, none for 5 and above 6', async () => {
		const visit = await open();
		await show(visit);
		ask('replay_from_list');
		for (const feature of features) {
			ask(feature, yes);
			await draw(visit, 100);
		}
		await leave(visit);
		expect(about(/^features/)).toEqual(['features_1', 'features_2', 'features_3', 'features_4', 'features_6']);
		expect(about(/_worked/)).toHaveLength(9);
		expect(about(/_tried/)).toHaveLength(9);
		expect(about(/replay/)).toEqual(['replay_from_list']);
	});

	it('says at 60 s whether none, one or several had worked, once', async () => {
		for (const [count, counter] of [[0, 'no_feature_at_60s'], [1, 'one_feature_at_60s'], [2, 'several_features_at_60s'], [9, 'several_features_at_60s']] as const) {
			requests = [];
			const visit = await open();
			await show(visit);
			for (const feature of features.slice(0, count)) ask(feature, yes);
			await draw(visit, 61_000);
			for (const feature of features) ask(feature, yes);
			await draw(visit, 61_000);
			await leave(visit);
			expect(messages()).not.toContain('refused');
			expect(about(/at_60s/)).toEqual([counter]);
		}
	});

	it('keeps the largest visit under the limits of one message', async () => {
		answer = async () => ({ status: 503 });
		const visit = await open();
		await show(visit);
		for (const feature of features) {
			ask(feature, yes);
			await draw(visit, 1000);
			lookAway(true);
			lookAway(false);
			await wait(0);
		}
		await draw(visit, 1_801_000, { every: 100 });
		await leave(visit);
		const last = requests.at(-1)?.body ?? '';
		expect(last.length).toBeLessThan(MAX_BYTES);
		expect(parseMessage(last, Date.now())?.batches.length).toBeLessThanOrEqual(MAX_BATCHES);
		expect(messages()).not.toContain('refused');
	});
});
