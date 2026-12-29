/** Follows one opened globe page, in memory only, and says what it saw as counters (ADR 0045). */
import type { FallbackCause } from '../globe/island';
import type { QualityTier } from '../globe/quality';
import type { Counter } from './dictionary';
import { Outbox } from './outbox';
import { FrameGauge } from './smoothness';

type Result = 'shown' | `failed_${FallbackCause | 'context'}`;

/** A longer time without a frame says nothing: the computer may have slept. */
const GAP_MS = 9000;
const FREEZE_MS = 1000;
const GAUGE_MS = 30_000;
const LONG_WAIT_MS = 10_000;
const WAITS: readonly [ms: number, counter: Counter][] = [
	[2000, 'first_image_over_2s'],
	[4000, 'first_image_over_4s'],
	[8000, 'first_image_over_8s'],
	[15_000, 'first_image_over_15s'],
];
/** Foreground times at which a message leaves. The observation ends at the last one. */
const SEND_AT_MS = [30, 60, 120, 300, 600, 1800].map((s) => s * 1000);
/** With the opening, the result and the times above: 13 messages at most. */
const MAX_HIDDEN_SENDS = 5;

export class Visit {
	readonly #canvas: HTMLCanvasElement;
	readonly #stop = new AbortController();
	readonly #gauge = new FrameGauge();
	/** Set once the page is first visible. */
	#outbox: Outbox | undefined;
	#visible = false;
	#focused = document.hasFocus();
	#lost = false;
	#result: Result | undefined;

	/** Visible time spent waiting for the result, and when the current stretch began. */
	#waited = 0;
	#waitingSince = 0;
	#left: 'under_10s' | 'over_10s' | undefined;

	#frameAt = Number.NaN;
	#earthDrawn = false;
	#wasGlobe = false;
	#tier: QualityTier | undefined;
	#startTier: QualityTier | undefined;
	#lowered = 0;
	#frozen = false;

	/** Time shown, visible and with the focus. */
	#foreground = 0;
	#gauged = false;
	#sendNext = 0;
	#hiddenSends = 0;

	/** `since` is when the page became visible, if it is. */
	constructor(canvas: HTMLCanvasElement, since: number) {
		this.#canvas = canvas;
		const { signal } = this.#stop;
		document.addEventListener('visibilitychange', () => (document.hidden ? this.#hide() : this.#show(performance.now())), { signal });
		const focus = () => {
			this.#focused = document.hasFocus();
			this.#frameAt = Number.NaN;
		};
		window.addEventListener('focus', focus, { signal });
		window.addEventListener('blur', focus, { signal });
		canvas.addEventListener('webglcontextlost', () => this.#lose(), { signal });
		canvas.addEventListener('webglcontextrestored', () => {
			this.#lost = false;
			this.#frameAt = Number.NaN;
		}, { signal });
		if (!document.hidden) this.#show(since);
	}

	/** Call after each frame drawn, with its time (ms), whether the Earth is in it and the share of the globe over the map. */
	frame(time: number, earth: boolean, tier: QualityTier, globe: number): void {
		if (this.#lost || this.#stop.signal.aborted) return;
		const ms = time - this.#frameAt;
		const wasGlobe = this.#wasGlobe;
		this.#frameAt = time;
		this.#wasGlobe = globe >= 1;
		const whole = ms >= 0 && ms <= GAP_MS;
		if (whole && ms >= FREEZE_MS) this.#frozen = true;

		if (this.#result === 'shown' && whole && this.#focused) {
			if (!this.#gauged && globe >= 1 && wasGlobe) this.#gauge.add(ms, this.#foreground);
			this.#foreground += ms;
		}
		if (tier !== this.#tier) this.#changeTier(tier);
		if (this.#result === 'shown') {
			this.#sayQuality();
			this.#sendInTime();
		} else if (!this.#result && earth) {
			if (this.#earthDrawn && !this.#canvas.getContext('webgl2')?.isContextLost()) this.#finish('shown');
			this.#earthDrawn = true;
		}
	}

	failed(cause: FallbackCause): void {
		this.#finish(`failed_${cause}`);
	}

	/** Call when the page goes away, before the globe is released: Chromium hides the page after that. */
	leave(): void {
		if (this.#visible) this.#hide();
		this.#stop.abort();
	}

	#show(now: number): void {
		this.#visible = true;
		this.#waitingSince = now;
		this.#frameAt = Number.NaN;
		if (this.#outbox) return;
		this.#outbox = new Outbox();
		this.#outbox.add('opened');
		// Failed before anyone looked.
		if (this.#result) this.#outbox.add(this.#result);
		this.#outbox.send();
	}

	#hide(): void {
		if (!this.#outbox) return;
		this.#waited = this.#waiting();
		this.#visible = false;
		if (!this.#result && !this.#left) {
			this.#left = this.#waited < LONG_WAIT_MS ? 'under_10s' : 'over_10s';
			this.#outbox.add(`left_${this.#left}`);
		}
		if (this.#result === 'shown') this.#sayGauge();
		if (this.#hiddenSends < MAX_HIDDEN_SENDS && this.#outbox.send()) this.#hiddenSends++;
	}

	#waiting(): number {
		return this.#waited + (this.#visible ? performance.now() - this.#waitingSince : 0);
	}

	/** One result per page. */
	#finish(result: Result): void {
		if (this.#result) return;
		this.#result = result;
		if (!this.#outbox) return;
		this.#outbox.add(result);
		if (this.#left) this.#outbox.add(`back_${this.#left}`);
		if (result === 'shown') {
			const waited = this.#waiting();
			for (const [ms, counter] of WAITS) if (waited > ms) this.#outbox.add(counter);
			if (this.#startTier) this.#outbox.add(`start_${this.#startTier}`);
			this.#sayQuality();
		}
		this.#outbox.send();
	}

	#lose(): void {
		this.#lost = true;
		if (this.#result === 'shown') this.#outbox?.add('image_lost');
		else this.#finish('failed_context');
	}

	/** The quality only goes down. */
	#changeTier(tier: QualityTier): void {
		if (this.#tier) {
			this.#lowered++;
			this.#gauge.settle(this.#foreground);
		} else this.#startTier = tier;
		this.#tier = tier;
	}

	#sayQuality(): void {
		if (this.#lowered >= 1) this.#outbox?.add('lowered_once');
		if (this.#lowered >= 2) this.#outbox?.add('lowered_twice');
		if (this.#frozen) this.#outbox?.add('frozen_1s');
	}

	#sayGauge(): void {
		if (this.#gauged) return;
		this.#gauged = true;
		this.#outbox?.add(this.#gauge.result());
	}

	#sendInTime(): void {
		if (this.#foreground >= GAUGE_MS) this.#sayGauge();
		if (this.#foreground < SEND_AT_MS[this.#sendNext]) return;
		while (this.#foreground >= SEND_AT_MS[this.#sendNext]) this.#sendNext++;
		this.#outbox?.send();
		if (this.#sendNext === SEND_AT_MS.length) this.#stop.abort();
	}
}
