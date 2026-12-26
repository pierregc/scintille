import type { SceneClock } from '../clock';

/** Development and PR previews only: one published hour with its relief light (ADR 0044), kept out of production. */
export const RELIEF_DEMO = {
	baseUrl: import.meta.env.PUBLIC_RELIEF_DEMO_URL || 'https://raw.githubusercontent.com/pierregc/scintille/demo/baked-cloud-relief/',
	start: Date.parse('2026-12-25T21:00:00Z'),
};

/** `?demo=relief` holds the scene in the demo hour, whichever way the clouds are drawn. */
export function applyReliefDemo(clock: SceneClock, search: string): boolean {
	if (new URLSearchParams(search).get('demo') !== 'relief') return false;
	clock.replay(RELIEF_DEMO.start);
	return true;
}
