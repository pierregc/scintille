import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QualityTier } from '../globe/quality';
import { type Counter, POSITIONS } from './dictionary';
import { MAX_BATCHES, MAX_BYTES, parseMessage } from './message';
import { Visit } from './page';

const names = Object.keys(POSITIONS) as Counter[];
const storage = new Map<string, string>();
let page: EventTarget & { hidden: boolean; hasFocus: () => boolean };
let canvas: HTMLCanvasElement;
let contextLost: boolean;
let requests: { init: RequestInit; body: string }[];
let answer: () => Promise<{ status: number }>;
let focused: boolean;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['performance', 'Date', 'setTimeout'], now: Date.parse('2026-12-29T18:00:00Z') });
	storage.clear();
	focused = true;
	contextLost = false;
	requests = [];
	answer = async () => ({ status: 204 });
	page = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => focused });
	canvas = Object.assign(new EventTarget(), { getContext: () => ({ isContextLost: () => contextLost }) }) as unknown as HTMLCanvasElement;
	vi.stubGlobal('document', page);
	vi.stubGlobal('window', new EventTarget());
	vi.stubGlobal('navigator', {});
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
	const visit = new Visit(canvas, performance.now());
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
async function draw(visit: Visit, ms: number, { every = 1000 / 60, tier = 'high' as QualityTier, earth = true, globe = 1 } = {}) {
	const frames = Math.round(ms / every);
	for (let i = 0; i < frames; i++) {
		vi.advanceTimersByTime(every);
		visit.frame(performance.now(), earth, tier, globe);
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
		expect(said()).toEqual(['opened', 'shown', 'start_high', 'image_lost', 'too_short']);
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
		expect(messages()).toEqual([[['opened']], [['shown', 'start_high']], [['too_short']]]);
	});
});

describe('smoothness', () => {
	const classOf = async (run: (visit: Visit) => Promise<void>) => {
		requests = [];
		const visit = await open();
		await show(visit);
		await run(visit);
		visit.leave();
		return said().filter((fact) => !['opened', 'shown', 'start_high'].includes(fact));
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
		expect(said()).toEqual(['opened', 'shown', 'start_high', 'too_short']);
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
		expect(messages()[2]).toEqual([['opened'], ['shown', 'start_high'], ['too_short']]);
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
		expect(messages()[2]).toEqual([['opened'], ['shown', 'start_high'], ['too_short']]);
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
