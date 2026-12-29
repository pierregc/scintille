import { GestureReader, type Gesture } from '../components/hud/hints';
import type { CameraProbe } from '../globe/app';

const SLOP_PX = 8;
const TURN_DEG = 1e-6;
const TILT_DEG = 2;
const ZOOM_SHARE = 0.02;
/** A zoom ends after this long without a new tick. */
const ZOOM_END_MS = 400;
const SLIDER = '[role=slider]';
const COMMANDS = `a, button, input, summary, ${SLIDER}`;

export interface HandEvents {
	/** The globe was touched or a command used. Returns the foreground time (ms). */
	act(): number;
	/** The view proves a gesture that began at this foreground time. */
	did(gesture: Gesture, at: number): void;
	/** The map is fully shown after a zoom by hand. */
	mapReached(): void;
}

const isWithin = (target: EventTarget | null, selector: string) => Boolean((target as Element | null)?.closest?.(selector));
const degreesApart = (a: number, b: number) => Math.abs(((((a - b) % 360) + 540) % 360) - 180);

/** Reads what the visitor does by hand. Views are compared here and forgotten. */
export class Hands {
	readonly #canvas: HTMLCanvasElement;
	readonly #look: () => CameraProbe | undefined;
	readonly #events: HandEvents;
	readonly #pressed = new Set<number>();
	#reader = new GestureReader(SLOP_PX);
	/** View and foreground time at the start of the gesture. */
	#from: CameraProbe | undefined;
	#at = 0;
	/** A right press says nothing until it moves. */
	#undecided = false;
	#zoom: { from: CameraProbe; at: number; last: number } | undefined;
	#zoomed = false;
	#mapByHand = false;

	constructor(canvas: HTMLCanvasElement, look: () => CameraProbe | undefined, events: HandEvents, signal: AbortSignal) {
		this.#canvas = canvas;
		this.#look = look;
		this.#events = events;
		// Pointers are read after the globe controls, which stop the wheel: that one is read before.
		window.addEventListener('pointerdown', (event) => this.#press(event), { signal });
		window.addEventListener('pointermove', (event) => this.#move(event), { signal });
		window.addEventListener('pointerup', (event) => this.#lift(event), { signal });
		window.addEventListener('pointercancel', (event) => this.#lift(event), { signal });
		window.addEventListener('wheel', (event) => this.#wheel(event), { signal, capture: true, passive: true });
		const command = (event: Event) => {
			if (isWithin(event.target, COMMANDS)) this.#command();
		};
		window.addEventListener('click', command, { signal, capture: true });
		window.addEventListener('input', command, { signal, capture: true });
		window.addEventListener('keydown', (event) => {
			if (event.defaultPrevented || event.key === 'Escape') this.#command();
		}, { signal });
	}

	/** Whether the globe or the timeline is held. */
	get holding(): boolean {
		return this.#pressed.size > 0;
	}

	/** Forgets what is under way. */
	release(): void {
		this.#pressed.clear();
		this.#reader = new GestureReader(SLOP_PX);
		this.#from = undefined;
		this.#zoom = undefined;
	}

	/** Call after each frame, with the share of the globe over the map. */
	frame(globe: number): void {
		if (!this.#zoom && !this.#mapByHand) return;
		const now = this.#look();
		if (!now) return;
		if (this.#zoom) {
			const { from, at, last } = this.#zoom;
			if (Math.abs(now.altitude - from.altitude) >= from.altitude * ZOOM_SHARE) {
				this.#zoomed = true;
				this.#events.did('zoom', at);
			}
			if (now.inMapRange && !from.inMapRange) this.#mapByHand = true;
			if (performance.now() - last > ZOOM_END_MS) this.#zoom = undefined;
		}
		if (now.flying || !now.inMapRange) this.#mapByHand = false;
		if (!this.#mapByHand || !this.#zoomed || globe > 0) return;
		this.#mapByHand = false;
		this.#events.mapReached();
	}

	#command(): void {
		this.#zoom = undefined;
		this.#events.act();
	}

	#press({ target, pointerId, clientX, clientY, button, ctrlKey }: PointerEvent): void {
		const onGlobe = target === this.#canvas;
		if (!onGlobe && !isWithin(target, SLIDER)) return;
		this.#pressed.add(pointerId);
		this.#zoom = undefined;
		const tilting = onGlobe && (button === 2 || (button === 0 && ctrlKey));
		this.#undecided = tilting;
		if (!tilting) this.#at = this.#events.act();
		// The middle button names no gesture.
		if (!onGlobe || button === 1) return;
		this.#reader.down(pointerId, clientX, clientY, tilting);
		this.#from = this.#look();
	}

	#move({ pointerId, clientX, clientY }: PointerEvent): void {
		const gesture = this.#reader.move(pointerId, clientX, clientY);
		const from = this.#from;
		const now = gesture && this.#look();
		if (!from || !now) return;
		if (this.#undecided) this.#at = this.#events.act();
		this.#undecided = false;
		const at = this.#at;
		if (gesture === 'zoom') this.#zoom = { from, at, last: performance.now() };
		else if (gesture === 'turn'
			? Math.max(Math.abs(now.lat - from.lat), degreesApart(now.lon, from.lon)) > TURN_DEG
			: Math.max(Math.abs(now.tilt - from.tilt), degreesApart(now.heading ?? 0, from.heading ?? 0)) >= TILT_DEG) this.#events.did(gesture, at);
	}

	#lift({ pointerId }: PointerEvent): void {
		if (!this.#pressed.delete(pointerId)) return;
		this.#reader.up(pointerId);
		this.#from = undefined;
		if (!this.#pressed.size) return;
		// The finger left down starts another gesture.
		this.#from = this.#look();
		this.#at = this.#events.act();
	}

	#wheel({ target }: WheelEvent): void {
		if (target !== this.#canvas) return;
		const at = this.#events.act();
		const now = performance.now();
		if (this.#zoom && now - this.#zoom.last <= ZOOM_END_MS) {
			this.#zoom.last = now;
			return;
		}
		const from = this.#look();
		this.#zoom = from && { from, at, last: now };
	}
}
