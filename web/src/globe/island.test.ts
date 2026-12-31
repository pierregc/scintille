import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GlobeAppOptions } from './app';
import { GLOBE_FALLBACK, GLOBE_GONE, mountGlobeIsland } from './island';
import { textOf } from '../i18n';

const createGlobeApp = vi.hoisted(() => vi.fn());
vi.mock('./app', () => ({ createGlobeApp }));

let target: EventTarget;

beforeEach(() => {
	vi.useFakeTimers();
	target = new EventTarget();
	vi.stubGlobal('window', target);
	vi.stubGlobal('document', { readyState: 'complete' });
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
	createGlobeApp.mockReset();
	vi.restoreAllMocks();
	vi.doMock('./app', () => ({ createGlobeApp }));
	vi.resetModules();
});

function elements(context: unknown) {
	return {
		canvas: { hidden: false, getContext: () => context } as unknown as HTMLCanvasElement,
		intro: { hidden: false } as HTMLElement,
		fallback: { hidden: true, dataset: {} } as HTMLElement,
		text: textOf('en'),
	};
}

describe('mountGlobeIsland', () => {
	it('keeps the intro and announces the fallback when WebGL2 is unavailable', async () => {
		const { canvas, intro, fallback, text } = elements(null);
		const announced = vi.fn();
		target.addEventListener(GLOBE_FALLBACK, announced);

		mountGlobeIsland({ canvas, intro, fallback, text });
		await vi.runAllTimersAsync();

		expect(canvas.hidden).toBe(true);
		expect(intro.hidden).toBe(false);
		expect(fallback.hidden).toBe(false);
		expect(fallback.dataset.cause).toBe('webgl');
		expect(announced).toHaveBeenCalledOnce();
		expect((announced.mock.calls[0][0] as CustomEvent).detail).toBe('webgl');
	});

	it('hides the intro at the first frame, and brings it back when the page is left', async () => {
		const dispose = vi.fn();
		createGlobeApp.mockReturnValue({ dispose });
		const { canvas, intro, fallback, text } = elements({});

		mountGlobeIsland({ canvas, intro, fallback, text });
		await vi.runAllTimersAsync();
		await vi.waitFor(() => expect(createGlobeApp).toHaveBeenCalledOnce());
		expect(intro.hidden).toBe(false);

		(createGlobeApp.mock.calls[0][2] as GlobeAppOptions).onFirstFrame?.();
		expect(intro.hidden).toBe(true);
		expect(fallback.hidden).toBe(true);

		target.dispatchEvent(new Event('pagehide'));
		expect(dispose).toHaveBeenCalledOnce();
		expect(intro.hidden).toBe(false);
	});

	it('says the globe could not load and drops the app when the textures fail', async () => {
		const dispose = vi.fn();
		createGlobeApp.mockReturnValue({ dispose });
		const { canvas, intro, fallback, text } = elements({});
		const events: string[] = [];
		target.addEventListener(GLOBE_GONE, () => events.push('gone'));
		target.addEventListener(GLOBE_FALLBACK, (event) => events.push((event as CustomEvent<string>).detail));

		mountGlobeIsland({ canvas, intro, fallback, text });
		await vi.runAllTimersAsync();
		await vi.waitFor(() => expect(createGlobeApp).toHaveBeenCalledOnce());
		(createGlobeApp.mock.calls[0][2] as GlobeAppOptions).onTexturesFailed?.();

		expect(dispose).toHaveBeenCalledOnce();
		expect(canvas.hidden).toBe(true);
		expect(intro.hidden).toBe(false);
		expect(fallback.hidden).toBe(false);
		expect(fallback.dataset.cause).toBe('textures');
		expect(events).toEqual(['gone', 'textures']);
	});

	it('says the globe could not load when its code is blocked', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.doMock('./app', () => { throw new Error('blocked'); });
		vi.resetModules();
		const island = await import('./island');
		const { canvas, intro, fallback, text } = elements({});

		island.mountGlobeIsland({ canvas, intro, fallback, text });
		await vi.runAllTimersAsync();
		await vi.waitFor(() => expect(fallback.hidden).toBe(false));

		expect(fallback.dataset.cause).toBe('code');
		expect(intro.hidden).toBe(false);
	});

	it('does not speak of WebGL when the globe fails to start', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		createGlobeApp.mockImplementation(() => { throw new Error('broken'); });
		const { canvas, intro, fallback, text } = elements({});

		mountGlobeIsland({ canvas, intro, fallback, text });
		await vi.runAllTimersAsync();
		await vi.waitFor(() => expect(fallback.dataset.cause).toBe('start'));
	});

	it('clears the message when the page comes back', async () => {
		createGlobeApp.mockReturnValue({ dispose: vi.fn() });
		const { canvas, intro, fallback, text } = elements({});
		mountGlobeIsland({ canvas, intro, fallback, text });
		await vi.runAllTimersAsync();
		await vi.waitFor(() => expect(createGlobeApp).toHaveBeenCalledOnce());
		(createGlobeApp.mock.calls[0][2] as GlobeAppOptions).onTexturesFailed?.();

		target.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
		expect(canvas.hidden).toBe(false);
		expect(fallback.hidden).toBe(true);
	});

	it('neither waits for the visit counters nor loads them after a refusal', async () => {
		const loaded = vi.fn();
		vi.doMock('../visits/page', () => {
			loaded();
			throw new Error('blocked');
		});
		vi.stubGlobal('navigator', {});
		createGlobeApp.mockReturnValue({ dispose: vi.fn() });
		for (const [counted, refused, calls] of [['', false, 0], ['1', true, 0], ['1', false, 1]] as const) {
			vi.stubEnv('PUBLIC_VISITS', counted);
			vi.stubGlobal('localStorage', { getItem: () => (refused ? 'refused' : null) });
			createGlobeApp.mockClear();
			mountGlobeIsland(elements({}));
			await vi.runAllTimersAsync();
			await vi.waitFor(() => expect(createGlobeApp).toHaveBeenCalledOnce());
			(createGlobeApp.mock.calls[0][2] as GlobeAppOptions).onFrame?.(0, true, 'high', 1, 60);
			expect(loaded).toHaveBeenCalledTimes(calls);
		}
		vi.unstubAllEnvs();
		vi.doUnmock('../visits/page');
	});
});
