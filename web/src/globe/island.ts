import type { Text } from '../i18n/text';
import type { GlobeApp } from './app';
import { getWebGL2Context } from './webgl';

/** Window events announcing the running globe app, for the HUD. */
export const GLOBE_READY = 'globe:ready';
export const GLOBE_GONE = 'globe:gone';
export const GLOBE_FALLBACK = 'globe:fallback';

/** Why the globe is not shown, the detail of `GLOBE_FALLBACK`: `start` is an error while creating it. */
export type FallbackCause = 'webgl' | 'code' | 'start' | 'textures';

interface IslandElements {
	canvas: HTMLCanvasElement;
	/** Shown until the globe draws, or for good when it cannot. */
	intro: HTMLElement;
	/** Its `data-cause` picks the message. */
	fallback: HTMLElement;
	text: Text;
	coverageLabel?: HTMLElement;
	cycloneLabels?: HTMLElement;
	mapHolder?: HTMLElement;
}

/** Resolves once the page has loaded and the main thread is idle. */
export async function afterLoadIdle(): Promise<void> {
	if (document.readyState !== 'complete') {
		await new Promise<void>((resolve) => window.addEventListener('load', () => resolve(), { once: true }));
	}
	await new Promise<void>((resolve) => {
		if ('requestIdleCallback' in window) window.requestIdleCallback(() => resolve(), { timeout: 2000 });
		else setTimeout(resolve, 200);
	});
}

/** Mounts the globe after load/idle, or shows the fallback when it cannot. */
export function mountGlobeIsland({ canvas, intro, fallback, text, coverageLabel, cycloneLabels, mapHolder }: IslandElements): void {
	let app: GlobeApp | undefined;
	let generation = 0;

	const release = () => {
		if (app) window.dispatchEvent(new CustomEvent(GLOBE_GONE));
		app?.dispose();
		app = undefined;
	};

	const showFallback = (cause: FallbackCause) => {
		release();
		canvas.hidden = true;
		fallback.dataset.cause = cause;
		fallback.hidden = false;
		window.dispatchEvent(new CustomEvent<FallbackCause>(GLOBE_FALLBACK, { detail: cause }));
	};

	const start = async () => {
		const current = ++generation;
		canvas.hidden = false;
		fallback.hidden = true;
		await afterLoadIdle();
		if (current !== generation) return;
		const context = getWebGL2Context(canvas);
		if (!context) return showFallback('webgl');
		const code = await import('./app').catch((error: unknown) => console.error('Globe code failed to load', error));
		if (current !== generation) return;
		if (!code) return showFallback('code');
		try {
			app = code.createGlobeApp(canvas, context, {
				text,
				coverageLabel,
				cycloneLabels,
				mapHolder,
				onFirstFrame: () => {
					intro.hidden = true;
				},
				onTexturesFailed: () => showFallback('textures'),
			});
			window.dispatchEvent(new CustomEvent(GLOBE_READY, { detail: app }));
		} catch (error) {
			console.error('Globe failed to start', error);
			showFallback('start');
		}
	};

	const stop = () => {
		generation++;
		release();
		intro.hidden = false;
	};

	window.addEventListener('pagehide', stop);
	window.addEventListener('pageshow', (event) => {
		if (event.persisted && !app) void start();
	});
	void start();
}
