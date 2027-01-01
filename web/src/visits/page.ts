/** Follows one opened globe page, in memory only, and says what it saw as counters (ADR 0045). */
import type { FallbackCause } from '../globe/island';
import type { Gesture } from '../components/hud/hints';
import type { CameraProbe } from '../globe/app';
import { FULL_FPS } from '../globe/pace';
import type { QualityTier } from '../globe/quality';
import { ASKED, type Asked, type Feature } from './asked';
import type { Counter } from './dictionary';
import { Hands } from './gestures';
import { Outbox } from './outbox';
import { FrameGauge, type Smoothness } from './smoothness';

type Step = readonly [ms: number, counter: Counter];
type Result = 'shown' | `failed_${FallbackCause | 'context'}`;

/** A longer time without a frame says nothing: the computer may have slept. */
const GAP_MS = 9000;
const FREEZE_MS = 1000;
const GAUGE_MS = 30_000;
const LONG_WAIT_MS = 10_000;
const WAITS: readonly Step[] = [
	[2000, 'first_image_over_2s'],
	[4000, 'first_image_over_4s'],
	[8000, 'first_image_over_8s'],
	[15_000, 'first_image_over_15s'],
];
const FOREGROUND = ([10, 30, 60, 90, 120, 300, 600, 1800] as const).map((s): Step => [s * 1000, `foreground_${s}s`]);
const VISIBLE = ([30, 60] as const).map((s): Step => [s * 1000, `visible_${s}s`]);
const QUIET = ([20, 60, 120] as const).map((s): Step => [s * 1000, `quiet_${s}s`]);
/** Left out of each stretch of quiet time. */
const QUIET_AFTER_MS = 10_000;
/** The first gesture began before this foreground time. */
const FIRST_GESTURE: readonly Step[] = [
	[5000, 'first_gesture_0_5s'],
	[15_000, 'first_gesture_5_15s'],
	[30_000, 'first_gesture_15_30s'],
	[60_000, 'first_gesture_30_60s'],
	[Infinity, 'first_gesture_60s'],
];
const LIFE_MS = 7_200_000;
/** Foreground times at which a message leaves. The observation ends at the last one. */
const SEND_AT_MS = [30, 60, 120, 300, 600, 1800].map((s) => s * 1000);
/** With the opening, the result and the times above: 13 messages at most. */
const MAX_HIDDEN_SENDS = 5;

/** Phones show one page at a time, and in-app browsers of the iPhone have no focus before a touch (WebKit bug 226025). */
const hasFocus = () => matchMedia('(pointer: coarse)').matches || document.hasFocus();

export class Visit {
	readonly #canvas: HTMLCanvasElement;
	readonly #stop = new AbortController();
	readonly #gauge = new FrameGauge();
	readonly #hands: Hands;
	readonly #list = document.querySelector<HTMLDetailsElement>('[data-storm-suggestions]');
	/** Set once the page is first visible. */
	#outbox: Outbox | undefined;
	#openedAt = 0;
	#visible = false;
	#focused = hasFocus();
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

	/** Time shown and visible, then with the focus too. */
	#seen = 0;
	#foreground = 0;
	/** Foreground time since something was last touched. */
	#still = 0;
	#wasQuiet = false;
	/** Foreground time of the first action. */
	#actedAt: number | undefined;
	#gestured = false;
	/** Features asked by hand, each with its latest request until it works. */
	readonly #asked = new Map<Feature, () => boolean>();
	#worked = 0;
	#workedAt60: number | undefined;
	#reported = false;
	#smoothness: Smoothness | undefined;
	#sendNext = 0;
	#hiddenSends = 0;

	/** `since` is when the page became visible, if it is. `look` gives the camera once the globe runs. */
	constructor(canvas: HTMLCanvasElement, since: number, look: () => CameraProbe | undefined) {
		this.#canvas = canvas;
		const { signal } = this.#stop;
		this.#hands = new Hands(canvas, look, {
			act: () => this.#act(),
			did: (gesture, at) => this.#did(gesture, at),
			mapReached: () => this.#outbox?.add('map_by_zoom'),
		}, signal);
		document.addEventListener('visibilitychange', () => (document.hidden ? this.#hide() : this.#show(performance.now())), { signal });
		const focus = () => {
			this.#focused = hasFocus();
			this.#frameAt = Number.NaN;
			if (!this.#focused) this.#pause();
		};
		window.addEventListener('focus', focus, { signal });
		window.addEventListener('blur', focus, { signal });
		window.addEventListener(ASKED, (event) => {
			const [feature, works] = (event as CustomEvent<Asked>).detail;
			if (works) this.#asked.set(feature, works);
			else this.#outbox?.add(feature);
		}, { signal });
		canvas.addEventListener('webglcontextlost', () => this.#lose(), { signal });
		canvas.addEventListener('webglcontextrestored', () => {
			this.#lost = false;
			this.#frameAt = Number.NaN;
		}, { signal });
		if (!document.hidden) this.#show(since);
	}

	/** Call after each frame drawn, with its time (ms), whether the Earth is in it, the share of the globe over the map and the frame rate aimed at. */
	frame(time: number, earth: boolean, tier: QualityTier, globe: number, fps = FULL_FPS): void {
		if (this.#lost || this.#stop.signal.aborted) return;
		const ms = time - this.#frameAt;
		const wasGlobe = this.#wasGlobe;
		this.#frameAt = time;
		this.#wasGlobe = globe >= 1;
		const whole = ms >= 0 && ms <= GAP_MS;
		if (whole && ms >= FREEZE_MS) this.#frozen = true;

		if (this.#result === 'shown') {
			if (whole) this.#count(ms, globe >= 1 && wasGlobe, fps);
			else if (ms > GAP_MS) {
				this.#outbox?.add('observation_cut');
				this.#pause();
			}
		}
		if (tier !== this.#tier) this.#changeTier(tier);
		if (this.#result === 'shown') {
			this.#sayQuality();
			this.#hands.frame(globe);
			this.#sayFeatures();
			this.#sendInTime(time);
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
		this.#openedAt = now;
		this.#outbox.add('opened');
		// Failed before anyone looked.
		if (this.#result) this.#outbox.add(this.#result);
		this.#outbox.send();
	}

	#hide(): void {
		if (!this.#outbox) return;
		this.#waited = this.#waiting();
		this.#visible = false;
		this.#pause();
		if (!this.#result && !this.#left) {
			this.#left = this.#waited < LONG_WAIT_MS ? 'under_10s' : 'over_10s';
			this.#outbox.add(`left_${this.#left}`);
		}
		if (this.#result === 'shown') this.#report();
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
			this.#hands.release();
			const waited = this.#waiting();
			for (const [ms, counter] of WAITS) if (waited > ms) this.#outbox.add(counter);
			if (this.#startTier) this.#outbox.add(`start_${this.#startTier}`);
			this.#sayQuality();
		}
		this.#outbox.send();
	}

	#lose(): void {
		this.#lost = true;
		this.#pause();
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

	#count(ms: number, onGlobe: boolean, fps: number): void {
		this.#seen += ms;
		this.#reach(VISIBLE, this.#seen);
		if (!this.#focused) return;
		if (!this.#smoothness && onGlobe) this.#gauge.add(ms, this.#foreground, 1000 / fps - 1000 / FULL_FPS);
		this.#foreground += ms;
		this.#reach(FOREGROUND, this.#foreground);
		if (this.#list?.open) this.#still = 0;
		else if (!this.#hands.holding) this.#still += ms;
		if (this.#reach(QUIET, this.#still - QUIET_AFTER_MS)) this.#wasQuiet = true;
	}

	/** Says each step reached. */
	#reach(steps: readonly Step[], ms: number): boolean {
		for (const [from, counter] of steps) {
			if (ms < from) break;
			this.#outbox?.add(counter);
		}
		return ms >= steps[0][0];
	}

	/** Ends the quiet stretch and any gesture under way. */
	#pause(): void {
		this.#still = 0;
		this.#hands.release();
	}

	#act(): number {
		if (this.#result !== 'shown' || this.#lost) return 0;
		// The next frame will also count the time before the action.
		const before = this.#focused ? performance.now() - this.#frameAt : 0;
		const uncounted = before > 0 && before <= GAP_MS ? before : 0;
		this.#still = -uncounted;
		const at = this.#foreground + uncounted;
		this.#actedAt ??= at;
		return at;
	}

	#did(gesture: Gesture, at: number): void {
		if (this.#result !== 'shown') return;
		this.#outbox?.add(gesture);
		if (this.#gestured) return;
		this.#gestured = true;
		this.#actedAt ??= at;
		const range = FIRST_GESTURE.find(([end]) => at < end);
		if (range) this.#outbox?.add(range[1]);
	}

	#sayGauge(): void {
		if (this.#smoothness) return;
		this.#smoothness = this.#gauge.result();
		this.#outbox?.add(this.#smoothness);
	}

	/** What is judged once, when the page is first hidden or the observation ends. */
	#report(): void {
		if (this.#reported) return;
		this.#reported = true;
		this.#sayGauge();
		this.#outbox?.add('report_received');
		if (this.#wasQuiet && this.#actedAt !== undefined) this.#outbox?.add('quiet_with_action');
	}

	/** Once each: the first request is a try, the first that works is a feature that worked. */
	#sayFeatures(): void {
		for (const [feature, works] of this.#asked) {
			this.#outbox?.add(`${feature}_tried`);
			if (!works()) continue;
			this.#asked.delete(feature);
			if (!this.#outbox?.add(`${feature}_worked`)) continue;
			const count = ++this.#worked;
			if (count < 5 || count === 6) this.#outbox.add(`features_${count as 1 | 2 | 3 | 4 | 6}`);
		}
	}

	#sendInTime(time: number): void {
		if (this.#foreground >= GAUGE_MS) this.#sayGauge();
		const over = time - this.#openedAt >= LIFE_MS;
		if (!over && this.#foreground < SEND_AT_MS[this.#sendNext]) return;
		while (this.#foreground >= SEND_AT_MS[this.#sendNext]) this.#sendNext++;
		if (this.#foreground >= 30_000) this.#outbox?.add((this.#actedAt ?? Infinity) < 30_000 ? 'active_at_30s' : 'silent_at_30s');
		if (this.#foreground >= 60_000) {
			this.#workedAt60 ??= this.#worked;
			this.#outbox?.add(`${(['no_feature', 'one_feature'] as const)[this.#workedAt60] ?? 'several_features'}_at_60s`);
		}
		if (this.#foreground >= 60_000 && this.#smoothness !== 'too_short') {
			this.#outbox?.add(this.#smoothness === 'smooth' || this.#smoothness === 'steady' ? 'fluid_60s' : 'rough_60s');
		}
		const ended = this.#sendNext === SEND_AT_MS.length;
		if (over && !ended) this.#outbox?.add('observation_cut');
		if (over || ended) this.#report();
		this.#outbox?.send();
		if (over || ended) this.#stop.abort();
	}
}
