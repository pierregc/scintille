import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GlobeAppOptions } from './app';
import { GLOBE_FALLBACK, mountGlobeIsland } from './island';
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
});

function elements(context: unknown) {
	return {
		canvas: { hidden: false, getContext: () => context } as unknown as HTMLCanvasElement,
		intro: { hidden: false } as HTMLElement,
		fallback: { hidden: true } as HTMLElement,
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
		expect(announced).toHaveBeenCalledOnce();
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
});
