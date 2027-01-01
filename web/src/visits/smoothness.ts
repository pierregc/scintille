export type Smoothness = 'smooth' | 'steady' | 'jerky' | 'slow' | 'too_short';

/** Left out at the start and after each quality change. */
const SETTLE_MS = 3000;
const MIN_USABLE_MS = 10_000;

/** Classes the frames of the globe from their count and the share within two limits: no list of times is kept. */
export class FrameGauge {
	#from = SETTLE_MS;
	#frames = 0;
	#ms = 0;
	#busy = 0;
	#within34 = 0;
	#within42 = 0;

	/** The quality changed at this foreground time (ms). */
	settle(at: number): void {
		this.#from = at + SETTLE_MS;
	}

	/** A frame that lasted `ms` from this foreground time, `held` of them on purpose while the globe rests. */
	add(ms: number, from: number, held = 0): void {
		if (from < this.#from) return;
		this.#frames++;
		this.#ms += ms;
		this.#busy += ms - held;
		if (ms - held <= 34) this.#within34++;
		if (ms - held <= 42) this.#within42++;
	}

	result(): Smoothness {
		if (this.#ms < MIN_USABLE_MS) return 'too_short';
		const fps = (this.#frames * 1000) / this.#busy;
		// The 95th percentile is within a limit when 95% of the frames are.
		const p95Within = (count: number) => count * 20 >= this.#frames * 19;
		if (fps < 27) return 'slow';
		if (fps >= 50 && p95Within(this.#within34)) return 'smooth';
		return p95Within(this.#within42) ? 'steady' : 'jerky';
	}
}
