/** Refreshes that come this much early still draw, so a 60 Hz screen keeps every frame despite timer jitter. */
const TOLERANCE_MS = 3;

export const FULL_FPS = 60;
/** Enough for the slow turn of a globe nobody touches, or of a window without the focus. */
export const REST_FPS = 30;
/** Time after the last gesture or flight before the globe rests; the opening gets two windows of FpsMonitor first. */
export const REST_AFTER_MS = 7000;

export function frameRate(focused: boolean, sinceMoveMs: number): number {
	return focused && sinceMoveMs < REST_AFTER_MS ? FULL_FPS : REST_FPS;
}

/** Skips display refreshes so the globe draws at most `fps` frames a second, whatever the screen's rate. */
export class FramePacer {
	fps: number;
	#next = Number.NEGATIVE_INFINITY;

	constructor(fps = FULL_FPS) {
		this.fps = fps;
	}

	/** Draws at the next refresh, for when the rate changes. */
	restart(): void {
		this.#next = Number.NEGATIVE_INFINITY;
	}

	/** Call on each display refresh with its time (ms); true when this one should draw. */
	due(now: number): boolean {
		if (now < this.#next - TOLERANCE_MS) return false;
		const interval = 1000 / this.fps;
		// Draws keep to a fixed schedule, so 90 or 144 Hz screens average the target; a late frame restarts it.
		this.#next = now - this.#next > interval ? now + interval : this.#next + interval;
		return true;
	}
}
