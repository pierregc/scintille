import { PerspectiveCamera } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGlobeControls, type GlobeControls } from '../globe/controls';
import { CAMERA_FLOOR_KM, FLIGHT, type FlyToOptions } from '../globe/flight';
import { MAP } from '../globe/map/mode';
import { Hands } from './gestures';

type Init = { pointerId?: number; pointerType?: string; button?: number; ctrlKey?: boolean; clientX?: number; clientY?: number; deltaY?: number };

/** Runs an event through the window, the canvas, its document, then the window again, as a browser does. */
class Page {
	readonly #listeners: { at: string; type: string; run: (event: unknown) => void; capture: boolean }[] = [];
	readonly document = this.#node('document');
	readonly window = { ...this.#node('window'), matchMedia: () => ({ matches: false }) };
	readonly canvas = {
		...this.#node('canvas'),
		clientHeight: 800,
		setPointerCapture() {},
		releasePointerCapture() {},
		style: {},
		getRootNode: () => this.document,
		ownerDocument: this.document,
	} as unknown as HTMLCanvasElement;

	#node(at: string) {
		return {
			addEventListener: (type: string, run: (event: unknown) => void, options?: { capture?: boolean }) => {
				this.#listeners.push({ at, type, run, capture: Boolean(options?.capture) });
			},
			removeEventListener: (type: string, run: (event: unknown) => void) => {
				const i = this.#listeners.findIndex((one) => one.at === at && one.type === type && one.run === run);
				if (i >= 0) this.#listeners.splice(i, 1);
			},
		};
	}

	fire(type: string, init: Init = {}) {
		let stopped = false;
		const event = {
			target: this.canvas, pointerId: 1, pointerType: 'mouse', button: 0, ctrlKey: false, clientX: 0, clientY: 0, pageX: init.clientX ?? 0, pageY: init.clientY ?? 0,
			deltaMode: 0, deltaY: 0, preventDefault() {}, stopImmediatePropagation: () => { stopped = true; }, ...init,
		};
		const phase = (at: string, capture?: boolean) => {
			for (const one of [...this.#listeners]) {
				if (!stopped && one.at === at && one.type === type && (capture === undefined || one.capture === capture)) one.run(event);
			}
		};
		phase('window', true);
		phase('canvas', true);
		phase('canvas', false);
		phase('document');
		phase('window', false);
	}
}

let page: Page;
let controls: GlobeControls;
let hands: Hands;
let did: string[];
let acts: number;
let time: number;

beforeEach(() => {
	page = new Page();
	vi.stubGlobal('window', page.window);
	vi.stubGlobal('document', page.document);
	FLIGHT.floorKm = MAP.floorKm;
	did = [];
	acts = 0;
	time = 0;
	const camera = new PerspectiveCamera(45, 1, 0.1, 100);
	const look = () => ({ ...controls.view(), flying: controls.flying(), inMapRange: false });
	hands = new Hands(page.canvas, look, { act: () => ++acts, did: (gesture) => did.push(gesture), mapReached() {} }, new AbortController().signal);
	controls = createGlobeControls(camera, page.canvas, 1, { now: () => time });
	controls.resize();
});
afterEach(() => {
	controls.dispose();
	FLIGHT.floorKm = CAMERA_FLOOR_KM;
	vi.unstubAllGlobals();
});

const frame = () => {
	time += 16;
	controls.update(time);
	hands.frame(1);
};
/** Moves pointers together or apart in ten steps. */
const slide = (pointers: { from: [number, number]; to: [number, number] }[], init: Init = {}) => {
	const at = ({ from, to }: (typeof pointers)[number], i: number, k: number) => ({ ...init, pointerId: i + 1, clientX: from[0] + (to[0] - from[0]) * k, clientY: from[1] + (to[1] - from[1]) * k });
	pointers.forEach((one, i) => page.fire('pointerdown', at(one, i, 0)));
	for (let step = 1; step <= 10; step++) {
		pointers.forEach((one, i) => page.fire('pointermove', at(one, i, step / 10)));
		frame();
	}
	pointers.forEach((one, i) => page.fire('pointerup', at(one, i, 1)));
	frame();
};
const gestures = () => [...new Set(did)];

const VIEWS: [name: string, view: FlyToOptions | null][] = [
	['on the globe', null],
	['close to the ground', { lat: 45, lon: 6, altitude: 300, tilt: 40, heading: 30 }],
	['on the map', { lat: 60, lon: 6, altitude: 60, tilt: 10 }],
];

describe.each(VIEWS)('gestures %s', (_name, view) => {
	beforeEach(() => {
		if (view) controls.place(view);
	});

	it.each([['up', 0, -80], ['down', 0, 80], ['sideways', 80, 0]])('reads a right drag %s as a tilt', (_way, dx, dy) => {
		// At nadir, there is only one way to tilt.
		if (!view && dy) slide([{ from: [200, 200], to: [200, 200 - dy] }], { button: 2 });
		did = [];
		slide([{ from: [200, 200], to: [200 + dx, 200 + dy] }], { button: 2 });
		expect(gestures()).toEqual(['tilt']);
		did = [];
		slide([{ from: [200, 200], to: [200 + dx, 200 - dy] }], { button: 0, ctrlKey: true });
		expect(gestures().filter((gesture) => gesture !== 'tilt')).toEqual([]);
	});

	it('reads a left drag as a turn only, whatever the heading does', () => {
		for (const to of [[600, 200], [200, 500], [500, 500]] as [number, number][]) {
			did = [];
			slide([{ from: [200, 200], to }]);
			expect(gestures()).toEqual(['turn']);
		}
	});

	it('reads one finger as a turn, a pinch as a zoom and two fingers together as a tilt', () => {
		const finger = { pointerType: 'touch' };
		slide([{ from: [200, 200], to: [260, 200] }], finger);
		expect(gestures()).toEqual(['turn']);
		did = [];
		slide([{ from: [200, 300], to: [150, 300] }, { from: [300, 300], to: [350, 300] }], finger);
		expect(gestures()).toContain('zoom');
		expect(gestures()).not.toContain('tilt');
		did = [];
		slide([{ from: [200, 300], to: [200, 200] }, { from: [300, 300], to: [300, 200] }], finger);
		expect(gestures()).toContain('tilt');
		expect(gestures()).not.toContain('zoom');
	});

	it('adds up the small ticks of a trackpad, then forgets them', () => {
		vi.useFakeTimers({ toFake: ['performance'] });
		const tick = (pause: number) => {
			page.fire('wheel', { deltaY: 6 });
			frame();
			vi.advanceTimersByTime(pause);
			frame();
		};
		for (let i = 0; i < 5; i++) tick(500);
		expect(did).toEqual([]);
		for (let i = 0; i < 20; i++) tick(30);
		expect(gestures()).toEqual(['zoom']);
		vi.useRealTimers();
	});

	it('reads nothing in a press, a right press or a short slip', () => {
		slide([{ from: [200, 200], to: [200, 200] }]);
		expect(acts).toBe(1);
		slide([{ from: [200, 200], to: [200, 200] }], { button: 2 });
		slide([{ from: [200, 200], to: [204, 204] }], { button: 2 });
		expect(acts).toBe(1);
		slide([{ from: [200, 200], to: [204, 204] }]);
		expect(did).toEqual([]);
	});
});

it('reads nothing in the starting rotation and in a flight', () => {
	for (let i = 0; i < 100; i++) frame();
	void controls.flyTo({ lat: 10, lon: 10, altitude: 900, tilt: 30, duration: 500 });
	for (let i = 0; i < 100; i++) frame();
	expect([did, acts]).toEqual([[], 0]);
});
