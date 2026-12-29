import type { Text } from '../i18n/text';
import type { GlobeApp } from './app';
import type { Visit } from '../visits/page';
import { isRefused } from '../visits/refusal';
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
	let visit: Visit | undefined;
	let visiting: Promise<void> | undefined;

	/** Counts this page (ADR 0045), unless refused. The globe never waits for it. */
	const follow = (since: number) => {
		if (!import.meta.env.PUBLIC_VISITS || isRefused()) return;
		const current = generation;
		visiting = import('../visits/page')
			.then(({ Visit }) => {
				if (current === generation) visit = new Visit(canvas, since, () => app?.probe());
			})
			.catch(() => {});
	};

	void import('../visits/trial').then(({ startTrial }) => startTrial());

	const release = () => {
		if (app) window.dispatchEvent(new CustomEvent(GLOBE_GONE));
		app?.dispose();
		app = undefined;
	};

	const showFallback = (cause: FallbackCause) => {
		void visiting?.then(() => visit?.failed(cause));
		release();
		canvas.hidden = true;
		fallback.dataset.cause = cause;
		fallback.hidden = false;
		window.dispatchEvent(new CustomEvent<FallbackCause>(GLOBE_FALLBACK, { detail: cause }));
	};

	const start = async (since: number) => {
		const current = ++generation;
		follow(since);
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
				onFrame: (time, earth, tier, globe) => {
					try {
						visit?.frame(time, earth, tier, globe);
					} catch {
						visit = undefined;
					}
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
		visit?.leave();
		visit = undefined;
		release();
		intro.hidden = false;
	};

	window.addEventListener('pagehide', stop);
	window.addEventListener('pageshow', (event) => {
		if (event.persisted && !app) void start(performance.now());
	});
	void start(0);
}
