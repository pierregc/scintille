import { type FlashRing, NO_DELAY, type RingWatcher, type SourceDelays } from '../live';
import { flashLook, flashSeed } from './channel';

/** Floats per flash: direction xyz, time (s from origin), intensity, radius (km), duration (ms), seed, then its look (`flashLook`: kind, leader and spread seconds). */
export const FLASH_STRIDE = 11;

/** Beyond this distance between scene time and origin, times are rebased to keep float32 precision. */
export const REBASE_MS = 6 * 3_600_000;

/** Share of the first flashes copied again past the end of the buffer, so a drawn window rarely wraps. */
const TAIL = 1 / 4;

const MIN_RADIUS_KM = 3;
const DEG = Math.PI / 180;

/** Called with a range of instances, in flashes, whose data changed. */
export type RangeListener = (start: number, count: number) => void;

/**
 * GPU-ready copy of a ring window, filled incrementally: the newest flashes, or, when the GPU
 * holds fewer flashes than the ring, the ones from the playhead on (replay).
 * Times are when a flash plays (event time plus its source delay), in seconds relative to `origin`
 * so they fit in float32.
 */
export class FlashInstances {
	readonly capacity: number;
	readonly data: Float32Array;
	/** Origin of stored times, UTC ms. */
	origin = Number.NaN;
	#count = 0;
	#generation = -1;
	#cursor = 0;
	/** Ring window on the GPU, in `ring.written` indices. */
	#start = 0;
	#end = 0;
	readonly #tail: number;
	readonly #ring: FlashRing;
	readonly #changes: RingWatcher;
	readonly #onRange: RangeListener;
	#delays: SourceDelays = NO_DELAY;
	/** How long a flash stays visible, so the window keeps it behind the playhead. */
	lookbackMs: number;

	/** Defaults to the ring's capacity, so the whole live window stays on the GPU. */
	constructor(ring: FlashRing, capacity = ring.capacity, onRange: RangeListener = () => {}, lookbackMs = 0) {
		if (!Number.isInteger(capacity) || capacity <= 0) throw new RangeError(`bad capacity ${capacity}`);
		this.capacity = capacity;
		this.#tail = Math.ceil(capacity * TAIL);
		this.data = new Float32Array((capacity + this.#tail) * FLASH_STRIDE);
		this.#ring = ring;
		this.#changes = ring.watch();
		this.#onRange = onRange;
		this.lookbackMs = lookbackMs;
	}

	/** Valid instances. */
	get count(): number {
		return this.#count;
	}

	/** Instances holding the stored flashes that play from `from` to `to` (UTC ms); a few others may come along. */
	window(from: number, to: number): { start: number; count: number } {
		const ranges = this.ranges(from, to);
		if (ranges.length === 0) return { start: 0, count: 0 };
		return ranges.length === 1 ? ranges[0] : { start: 0, count: this.#count };
	}

	/** The same instances strictly in the order they were stored: two ranges when they wrap around the buffer. */
	ranges(from: number, to: number): { start: number; count: number }[] {
		const first = Math.max(this.#end - this.#count, this.#firstAt(from - this.#delays.max));
		const count = Math.min(this.#end, this.#firstAt(to - this.#delays.min + 1)) - first;
		if (count <= 0) return [];
		const start = (((this.#cursor - (this.#end - first)) % this.capacity) + this.capacity) % this.capacity;
		const head = this.capacity - start;
		return count <= head + this.#tail ? [{ start, count }] : [{ start, count: head }, { start: 0, count: count - head }];
	}

	/** Copies what the playhead needs and was not copied yet; reloads after a rebase or a seek back out of the window. */
	sync(sceneTime: number, delays = NO_DELAY): void {
		const ring = this.#ring;
		if (this.#generation !== ring.generation) {
			this.#generation = ring.generation;
			this.#count = this.#cursor = this.#start = this.#end = 0;
			this.origin = Number.NaN;
		}
		const oldest = ring.written - ring.size;
		const changed = this.#changes.from;
		this.#changes.from = Number.POSITIVE_INFINITY;
		// When the lookback holds more than fits, keep the flashes closest to the playhead.
		const need = Math.max(
			this.#firstAt(sceneTime - this.lookbackMs - delays.max),
			this.#firstAt(sceneTime - delays.min + 1) - this.capacity,
		);
		const from = Math.max(oldest, Math.min(need, ring.written - this.capacity));
		this.#start = Math.max(this.#start, oldest, this.#end - this.capacity);
		if (
			delays !== this.#delays ||
			!(Math.abs(sceneTime - this.origin) < REBASE_MS) ||
			need < this.#start ||
			changed < Math.min(this.#end, Math.max(this.#start, from))
		) {
			this.origin = Math.round(sceneTime);
			this.#delays = delays;
			this.#count = 0;
			this.#cursor = 0;
			this.#start = this.#end = from;
		} else if (changed < this.#end) {
			// A late chunk was merged into the window: copy again from where it landed.
			const back = this.#end - changed;
			this.#cursor = (this.#cursor - back + this.capacity) % this.capacity;
			this.#count -= back;
			this.#end = changed;
		} else if (this.#end < from) {
			// Skip flashes the playhead has already passed.
			this.#start = this.#end = from;
		}
		const room = this.capacity - (this.#end - Math.max(need, this.#start));
		this.#copy(Math.min(ring.written - this.#end, room));
	}

	/** Written index of the first stored flash at or after `time`. */
	#firstAt(time: number): number {
		const ring = this.#ring;
		let lo = 0;
		let hi = ring.size;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (ring.time[ring.slot(mid)] < time) lo = mid + 1;
			else hi = mid;
		}
		return ring.written - ring.size + lo;
	}

	#copy(n: number): void {
		if (n <= 0) return;
		const ring = this.#ring;
		const data = this.data;
		const delays = this.#delays.ms;
		const first = this.#end - (ring.written - ring.size);
		const start = this.#cursor;
		for (let k = 0; k < n; k++) {
			const s = ring.slot(first + k);
			const lat = ring.lat[s] * DEG;
			const lon = ring.lon[s] * DEG;
			const o = this.#cursor * FLASH_STRIDE;
			const cosLat = Math.cos(lat);
			// Same convention as latLonToVector, without allocating.
			data[o] = cosLat * Math.cos(lon);
			data[o + 1] = Math.sin(lat);
			data[o + 2] = -cosLat * Math.sin(lon);
			data[o + 3] = (ring.time[s] + delays[ring.source[s]] - this.origin) / 1000;
			data[o + 4] = ring.intensity[s];
			const radius = Math.max(MIN_RADIUS_KM, Math.sqrt(ring.areaKm2[s] / Math.PI));
			const seed = flashSeed(ring.time[s], ring.lat[s], ring.lon[s]);
			data[o + 5] = radius;
			data[o + 6] = ring.durationMs[s];
			data[o + 7] = seed;
			data.set(flashLook(seed, ring.durationMs[s], ring.areaKm2[s], radius), o + 8);
			this.#cursor = (this.#cursor + 1) % this.capacity;
		}
		this.#end += n;
		this.#count = Math.min(this.#count + n, this.capacity);
		const head = Math.min(n, this.capacity - start);
		this.#onRange(start, head);
		this.#copyTail(start, head);
		if (n > head) {
			this.#onRange(0, n - head);
			this.#copyTail(0, n - head);
		}
	}

	#copyTail(start: number, count: number): void {
		const n = Math.min(count, this.#tail - start);
		if (n <= 0) return;
		this.data.copyWithin((this.capacity + start) * FLASH_STRIDE, start * FLASH_STRIDE, (start + n) * FLASH_STRIDE);
		this.#onRange(this.capacity + start, n);
	}
}
