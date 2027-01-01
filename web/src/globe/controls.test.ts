import { PerspectiveCamera, Vector3 } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGlobeControls, type GlobeControls, WHEEL, wheelPixels } from './controls';
import { FLIGHT, worldToKm } from './flight';
import { floorRange } from './surface';
import fixture from '../../../fixtures/storms/2026-07-15-orlando.json';
import type { StormDetail } from '../contract/types';
import { SceneClock } from './clock';
import { StormReplay } from './replay';
import { ReplayNavigation } from './replay/navigation';
import { frameStorm, REPLAY_FRAME } from './replay/framing';

const R = 1;

function fakeElement() {
	const listeners = new Map<string, ((event: unknown) => void)[]>();
	const addEventListener = (type: string, listener: (event: unknown) => void) =>
		listeners.set(type, [...new Set([...(listeners.get(type) ?? []), listener])]);
	// Orbit controls follow a gesture on the document, where the events of the element bubble.
	const doc = { addEventListener, removeEventListener() {} };
	const element = {
		addEventListener,
		removeEventListener() {},
		clientWidth: 800,
		clientHeight: 800,
		getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 800 }),
		setPointerCapture() {},
		releasePointerCapture() {},
		style: {},
		getRootNode: () => doc,
		ownerDocument: doc,
	};
	const fire = (type: string, event: Record<string, unknown>) => {
		for (const listener of listeners.get(type) ?? []) {
			listener({ pointerId: 1, pointerType: 'mouse', button: 0, clientX: 0, clientY: 0, preventDefault() {}, stopImmediatePropagation() {}, pageX: event.clientX ?? 0, pageY: event.clientY ?? 0, ...event });
		}
	};
	const pointerDown = () => fire('pointerdown', {});
	return { element: element as unknown as HTMLElement, pointerDown, fire };
}

describe('wheelPixels', () => {
	it('reads every wheel as notches of 100 pixels', () => {
		expect(wheelPixels({ deltaY: 100, deltaMode: 0, ctrlKey: false })).toBe(100);
		expect(wheelPixels({ deltaY: -WHEEL.macTickPx, deltaMode: 0, ctrlKey: false })).toBe(-100);
		expect(wheelPixels({ deltaY: 3, deltaMode: 1, ctrlKey: false })).toBeCloseTo(100, 9);
		expect(wheelPixels({ deltaY: 7, deltaMode: 0, ctrlKey: false })).toBe(7);
		expect(wheelPixels({ deltaY: 2, deltaMode: 0, ctrlKey: true })).toBe(20);
		expect(wheelPixels({ deltaY: -40 * WHEEL.macTickPx, deltaMode: 0, ctrlKey: false })).toBe(-300);
	});
});

describe('createGlobeControls flight handoff', () => {
	let time = 0;
	let camera: PerspectiveCamera;
	let controls: GlobeControls;
	let pointerDown: () => void;
	let fire: (type: string, event: Record<string, unknown>) => void;
	let reducedMotion: { matches: boolean };

	beforeEach(() => {
		reducedMotion = { matches: false };
		vi.stubGlobal('window', { matchMedia: () => reducedMotion });
		time = 0;
		camera = new PerspectiveCamera(45, 1, 0.1, 100);
		const fake = fakeElement();
		pointerDown = fake.pointerDown;
		fire = fake.fire;
		controls = createGlobeControls(camera, fake.element, R, { now: () => time });
		controls.resize();
	});

	afterEach(() => {
		controls.dispose();
		vi.unstubAllGlobals();
	});

	const step = (ms: number) => {
		time += ms;
		controls.update(time);
	};

	it('clamps a too-low nadir destination so arrival does not jump', async () => {
		const arrived = controls.flyTo({ lat: 10, lon: 20, altitude: 400, duration: 1000 });
		step(999);
		const beforeArrival = camera.position.clone();
		step(1);
		await expect(arrived).resolves.toBe(true);
		expect(camera.position.distanceTo(beforeArrival)).toBeLessThan(0.01);
		const atArrival = camera.position.clone();
		step(16);
		expect(camera.position.distanceTo(atArrival)).toBeLessThan(1e-6);
		expect(worldToKm(camera.position.length() - R, R)).toBeGreaterThan(400);
	});

	it('keeps the camera orientation when the user interrupts a polar flight', async () => {
		const first = controls.flyTo({ lat: 60, lon: 0, duration: 0 });
		step(1);
		await first;
		const flight = controls.flyTo({ lat: 60, lon: 180, duration: 1000 });
		step(500);
		const before = camera.quaternion.clone();
		pointerDown();
		await expect(flight).resolves.toBe(false);
		expect(camera.quaternion.angleTo(before)).toBeLessThan(1e-6);
		step(16);
		expect(camera.quaternion.angleTo(before)).toBeLessThan(0.05);
		for (let i = 0; i < 60; i++) step(16);
		const up = new Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
		const forward = new Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
		expect(up.dot(new Vector3(0, 1, 0).projectOnPlane(forward).normalize())).toBeCloseTo(1, 3);
	});

	const interruptSurfaceFlight = async (tilt: number, reduced = false) => {
		reducedMotion.matches = false;
		controls.place({ lat: 10, lon: 20, altitude: 400, tilt, heading: 30 });
		const flight = controls.flyTo({ lat: 12, lon: 22, altitude: 3000, tilt: 20, duration: 1000 });
		step(400);
		const before = { position: camera.position.clone(), quaternion: camera.quaternion.clone() };
		reducedMotion.matches = reduced;
		pointerDown();
		await expect(flight).resolves.toBe(false);
		return before;
	};

	it.each([60, 86])('eases out the roll when the user interrupts a surface flight from a %i degree tilt', async (tilt) => {
		// Reduced motion lands on the surface pose at once: the pose the easing must converge to.
		await interruptSurfaceFlight(tilt, true);
		const surface = { position: camera.position.clone(), quaternion: camera.quaternion.clone() };
		fire('pointerup', {});
		const before = await interruptSurfaceFlight(tilt);
		expect(before.quaternion.angleTo(surface.quaternion)).toBeGreaterThan(0.03);
		expect(camera.quaternion.angleTo(before.quaternion)).toBeLessThan(1e-6);
		expect(camera.position.distanceTo(before.position)).toBeLessThan(1e-9);
		let previous = camera.quaternion.clone();
		for (let i = 0; i < 40; i++) {
			step(16);
			expect(camera.quaternion.angleTo(previous)).toBeLessThan(0.005);
			previous = camera.quaternion.clone();
		}
		expect(camera.quaternion.angleTo(surface.quaternion)).toBeLessThan(1e-6);
		expect(camera.position.distanceTo(surface.position)).toBeLessThan(1e-9);
	});

	it('moves on from the eased pose when a gesture starts during the easing', async () => {
		let shown = (await interruptSurfaceFlight(60)).quaternion;
		const turns = (bound: number) => {
			expect(camera.quaternion.angleTo(shown)).toBeLessThan(bound);
			shown = camera.quaternion.clone();
		};
		const frames = (count: number) => {
			for (let i = 0; i < count; i++) {
				step(16);
				turns(0.005);
			}
		};
		turns(1e-6);
		frames(12);
		fire('pointermove', { clientX: 1 });
		turns(0.005);
		fire('pointerup', { clientX: 1 });
		fire('wheel', { deltaY: 1, deltaMode: 0 });
		expect(controls.flying()).toBe(false);
		turns(0.005);
		frames(40);

		// A tilt that starts from the globe view while its own roll eases out.
		await settle(controls.flyTo({ lat: 60, lon: 0, altitude: 8000, duration: 0 }));
		const flight = controls.flyTo({ lat: 60, lon: 180, duration: 1000 });
		step(500);
		shown = camera.quaternion.clone();
		fire('pointerdown', { button: 2 });
		await expect(flight).resolves.toBe(false);
		turns(1e-6);
		frames(6);
		fire('pointermove', { button: 2, clientY: -1 });
		turns(0.01);
		frames(40);
	});

	it('drops the leftover roll when a view is placed at once', async () => {
		const spot = { lat: 30, lon: -40, altitude: 900, tilt: 40, heading: 10 };
		controls.place(spot);
		const placed = camera.quaternion.clone();
		await interruptSurfaceFlight(60);
		controls.place(spot);
		expect(camera.quaternion.angleTo(placed)).toBeLessThan(1e-6);
		step(16);
		expect(camera.quaternion.angleTo(placed)).toBeLessThan(1e-6);
	});

	it.each([
		['place', () => controls.place({ lat: -20, lon: 100, altitude: 5000 })],
		['centerOn', () => controls.centerOn(-20, 100)],
	])('drops the leftover roll when %s leaves a tilted view for the globe', async (_, cut) => {
		await settle(controls.flyTo({ lat: 10, lon: 20, altitude: 900, tilt: 60, duration: 0 }));
		cut();
		const placed = camera.quaternion.clone();
		step(16);
		expect(camera.quaternion.angleTo(placed)).toBeLessThan(1e-3);
	});

	const height = () => camera.position.length() - R;
	const tiltOf = () => {
		const forward = new Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
		const b = camera.position.dot(forward);
		const ground = camera.position.clone().addScaledVector(forward, -b - Math.sqrt(b * b - camera.position.lengthSq() + R * R));
		return (forward.clone().negate().angleTo(ground.normalize()) * 180) / Math.PI;
	};
	const drag = (dy: number, event: Record<string, unknown>) => {
		fire('pointerdown', { clientY: 0, ...event });
		for (let y = 0; Math.abs(y) < Math.abs(dy); y += Math.sign(dy) * 10) fire('pointermove', { clientY: y, ...event });
		fire('pointerup', { clientY: dy, ...event });
	};

	it('tilts toward the horizon with a right drag and keeps the camera above the clouds', async () => {
		await settle(controls.flyTo({ lat: 10, lon: 20, altitude: 300, tilt: 0, duration: 0 }));
		drag(-2000, { button: 2 });
		expect(controls.view().tilt).toBeCloseTo(90, 9);
		expect(worldToKm(height(), R)).toBeGreaterThan(400 - 1e-6);
		drag(2000, { button: 2 });
		expect(tiltOf()).toBeLessThan(1);
	});

	it.each([
		['iss', { altitude: 400, tilt: 1 }],
		['window', { altitude: 740, tilt: 60 }],
		['Horizon', { altitude: worldToKm(floorRange((72 * Math.PI) / 180, R), R) + 1, tilt: 72 }],
	])('tilts past 85 degrees from the %s view with one drag and comes back to it', async (_, start) => {
		await settle(controls.flyTo({ lat: 10, lon: 20, heading: 30, duration: 0, ...start }));
		const position = camera.position.clone();
		const quaternion = camera.quaternion.clone();
		// The helper moves 10 px less than asked, and stays short of 90 degrees so the way back is exact.
		const pixels = Math.floor(((89 - start.tilt) * Math.PI) / 180 / 0.005 / 10) * 10 + 10;
		drag(-pixels, { button: 2 });
		expect(controls.view().tilt).toBeGreaterThan(85);
		expect(worldToKm(height(), R)).toBeGreaterThan(400 - 1e-6);
		drag(pixels, { button: 2 });
		expect(camera.position.distanceTo(position)).toBeLessThan(1e-9);
		expect(camera.quaternion.angleTo(quaternion)).toBeLessThan(1e-6);
		drag(-2000, { button: 2 });
		expect(controls.view().tilt).toBeCloseTo(90, 9);
	});

	it('reaches 90 degrees from the floor with a two finger drag', async () => {
		await settle(controls.flyTo({ lat: 10, lon: 20, altitude: 400, tilt: 1, duration: 0 }));
		const touch = { pointerType: 'touch' };
		fire('pointerdown', { ...touch, pointerId: 1, clientX: 0, clientY: 0 });
		fire('pointerdown', { ...touch, pointerId: 2, clientX: 100, clientY: 0 });
		for (let y = 0; y > -400; y -= 10) {
			fire('pointermove', { ...touch, pointerId: 1, clientX: 0, clientY: y });
			fire('pointermove', { ...touch, pointerId: 2, clientX: 100, clientY: y });
		}
		fire('pointerup', { ...touch, pointerId: 1 });
		fire('pointerup', { ...touch, pointerId: 2 });
		expect(controls.view().tilt).toBeCloseTo(90, 9);
		expect(worldToKm(height(), R)).toBeCloseTo(400, 6);
	});

	it('shares and restores a raised gaze, and keeps it when a flight is interrupted', async () => {
		controls.place({ lat: 10, lon: 20, altitude: 400, tilt: 86, heading: 30 });
		const shared = controls.view();
		expect(shared.tilt).toBeCloseTo(86, 9);
		const position = camera.position.clone();
		const quaternion = camera.quaternion.clone();
		controls.place({ lat: 0, lon: 0, altitude: 900, tilt: 20 });
		controls.place(shared);
		expect(camera.position.distanceTo(position)).toBeLessThan(1e-9);
		expect(camera.quaternion.angleTo(quaternion)).toBeLessThan(1e-6);
		const flight = controls.flyTo({ lat: 12, lon: 22, altitude: 3000, tilt: 20, duration: 1000 });
		step(400);
		const forward = () => new Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
		const before = { position: camera.position.clone(), forward: forward() };
		pointerDown();
		await expect(flight).resolves.toBe(false);
		expect(camera.position.distanceTo(before.position)).toBeLessThan(1e-9);
		for (let i = 0; i < 40; i++) step(16);
		// Dropping the gaze left at this point would turn the view by 0.08 rad; easing out the flight's roll turns it a little.
		expect(forward().angleTo(before.forward)).toBeLessThan(0.01);
	});

	it('wheels from the globe view down to the floor and back out', async () => {
		const floorKm = FLIGHT.floorKm;
		FLIGHT.floorKm = 30;
		try {
			await settle(controls.flyTo({ lat: 48.85, lon: 2.35, altitude: 12000, duration: 0 }));
			let notches = 0;
			while (controls.view().altitude > 30.5 && notches < 60) {
				fire('wheel', { deltaY: -100, deltaMode: 0 });
				notches++;
			}
			expect(controls.onSurface()).toBe(true);
			expect(controls.view().altitude).toBeCloseTo(30, 0);
			expect(notches).toBeLessThan(40);
			controls.place({ lat: 48.85, lon: 2.35, altitude: 400, tilt: 0.01 });
			let fromOrbit = 0;
			while (controls.view().altitude > 30.5) {
				fire('wheel', { deltaY: -WHEEL.macTickPx, deltaMode: 0 });
				fromOrbit++;
			}
			expect(fromOrbit).toBeGreaterThanOrEqual(8);
			expect(fromOrbit).toBeLessThanOrEqual(12);
			for (let i = 0; i < 20; i++) fire('wheel', { deltaY: 100, deltaMode: 0 });
			for (let i = 0; i < 80; i++) step(16);
			expect(controls.onSurface()).toBe(false);
			expect(controls.view().altitude).toBeGreaterThan(5000);
		} finally {
			FLIGHT.floorKm = floorKm;
		}
	});

	it('pinches from the globe view down to the floor', async () => {
		const floorKm = FLIGHT.floorKm;
		FLIGHT.floorKm = 40;
		const touch = (type: string, pointerId: number, x: number) => fire(type, { pointerType: 'touch', pointerId, clientX: x, clientY: 400 });
		const pinch = (from: number, to: number) => {
			touch('pointerdown', 1, 200 - from);
			touch('pointerdown', 2, 200 + from);
			for (let i = 1; i <= 10; i++) {
				const reach = from + ((to - from) * i) / 10;
				touch('pointermove', 1, 200 - reach);
				touch('pointermove', 2, 200 + reach);
			}
			touch('pointerup', 1, 200 - to);
			touch('pointerup', 2, 200 + to);
			for (let i = 0; i < 60; i++) step(16);
		};
		try {
			controls.resize();
			for (let i = 0; i < 12; i++) pinch(20, 180);
			expect(controls.onSurface()).toBe(true);
			expect(controls.view().altitude).toBeCloseTo(40, 0);
			for (let i = 0; i < 12; i++) pinch(180, 20);
			expect(controls.onSurface()).toBe(false);
			expect(controls.view().altitude).toBeGreaterThan(5000);
		} finally {
			FLIGHT.floorKm = floorKm;
		}
	});

	it('stays close when zooming out a little from a grazing view', async () => {
		await settle(controls.flyTo({ lat: 10, lon: 20, altitude: 400, tilt: 90, duration: 0 }));
		fire('wheel', { deltaY: 100, deltaMode: 0 });
		expect(controls.flying()).toBe(false);
		expect(controls.view().tilt).toBeCloseTo(90, 9);
		expect(worldToKm(height(), R)).toBeLessThan(1000);
	});

	it('places a surface view at once and reports visitor input', async () => {
		const inputs: string[] = [];
		const off = controls.onInput(() => inputs.push('input'));
		controls.place({ lat: 10, lon: 20, altitude: 700, tilt: 20, heading: 30 });
		expect(controls.onSurface()).toBe(true);
		expect(controls.flying()).toBe(false);
		const view = controls.view();
		expect(view.lat).toBeCloseTo(10, 6);
		expect(view.lon).toBeCloseTo(20, 6);
		expect(view.altitude).toBeCloseTo(700, 3);
		expect(view.tilt).toBeCloseTo(20, 6);
		expect(view.heading).toBeCloseTo(30, 6);
		controls.place({ lat: 10, lon: 20, altitude: 10, tilt: 20 });
		expect(controls.view().altitude).toBeGreaterThan(400);
		const flight = controls.flyTo({ lat: 0, lon: 0, altitude: 900, tilt: 20, duration: 1000 });
		controls.place({ lat: 40, lon: 40, altitude: 700, tilt: 20 });
		expect(controls.flying()).toBe(true);
		expect(controls.view().lat).toBeLessThan(15);
		fire('wheel', { deltaY: 10, deltaMode: 0 });
		await expect(flight).resolves.toBe(false);
		pointerDown();
		expect(inputs).toEqual(['input', 'input']);
		off();
		pointerDown();
		expect(inputs).toHaveLength(2);
	});

	const spins = (count = 100) => {
		for (let i = 0; i < 300; i++) step(16);
		const before = camera.position.clone();
		for (let i = 0; i < count; i++) step(500);
		return camera.position.distanceTo(before) > 1e-6;
	};

	it('holds the rotation while asked, then turns again', () => {
		expect(spins()).toBe(true);
		controls.holdRotation(true);
		expect(spins()).toBe(false);
		controls.holdRotation(false);
		expect(spins()).toBe(true);
	});

	it('stops turning for good once the globe is touched', () => {
		expect(spins()).toBe(true);
		pointerDown();
		fire('pointerup', { button: 0 });
		expect(spins(200)).toBe(false);
	});

	it('stops turning for good after a wheel zoom', () => {
		fire('wheel', { deltaY: 10, deltaMode: 0 });
		expect(spins(200)).toBe(false);
	});

	it('stops turning for good after a flight', async () => {
		await settle(controls.flyTo({ lat: 0, lon: 0, altitude: 20_000, tilt: 0, duration: 0 }));
		expect(spins(200)).toBe(false);
	});

	it('tilts with a ctrl click, as on a Mac trackpad', () => {
		const before = camera.position.clone();
		drag(-100, { button: 0, ctrlKey: true });
		expect(camera.position.distanceTo(before)).toBeGreaterThan(0.01);
	});

	it('tilts with a two finger vertical drag', () => {
		const before = camera.position.clone();
		const touch = { pointerType: 'touch' };
		fire('pointerdown', { ...touch, pointerId: 1, clientX: 0, clientY: 0 });
		fire('pointerdown', { ...touch, pointerId: 2, clientX: 100, clientY: 0 });
		for (let y = 0; y > -200; y -= 10) {
			fire('pointermove', { ...touch, pointerId: 1, clientX: 0, clientY: y });
			fire('pointermove', { ...touch, pointerId: 2, clientX: 100, clientY: y });
		}
		fire('pointerup', { ...touch, pointerId: 1 });
		fire('pointerup', { ...touch, pointerId: 2 });
		expect(camera.position.distanceTo(before)).toBeGreaterThan(0.01);
	});

	it('eases back to the globe view when zooming out of a tilted view', async () => {
		await settle(controls.flyTo({ lat: 10, lon: 20, altitude: 500, tilt: 60, duration: 0 }));
		for (let i = 0; i < 20; i++) fire('wheel', { deltaY: 200, deltaMode: 0 });
		for (let i = 0; i < 80; i++) step(16);
		expect(tiltOf()).toBeLessThan(0.5);
		const forward = new Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
		expect(forward.dot(camera.position.clone().normalize())).toBeCloseTo(-1, 3);
	});

	it.each([16 / 9, 9 / 16])('round trips a dragged zero-tilt surface view through sharing and history at aspect %s', async (aspect) => {
		camera.fov = 35;
		camera.aspect = aspect;
		camera.updateProjectionMatrix();
		controls.resize();
		const clock = new SceneClock(() => time);
		const data = {
			openStorm: vi.fn(async () => { clock.replay(Date.parse(fixture.storm.t_start), 60); return fixture as StormDetail; }),
			live: async () => { clock.live(); },
		};
		const replay = new StormReplay(data, clock, controls, 'https://feed.test/', () => ({ fov: camera.fov, aspect }));
		let url = new URL('https://scintille.app/');
		const navigation = new ReplayNavigation(replay, clock, controls, {
			url: () => url, write: (next) => { url = next; }, onPop: () => () => {},
		});
		try {
			const opening = replay.open(fixture.storm.slug);
			await Promise.resolve();
			step(2800);
			await opening;
			drag(2000, { button: 2 });
			const original = controls.view();
			expect(original.tilt).toBeCloseTo(0, 4);
			expect(original.altitude).toBeCloseTo(frameStorm(fixture.bounds, 35, aspect).altitude, 1);
			const shared = navigation.shareUrl();
			for (const fresh of [false, true]) {
				if (fresh) await replay.live();
				await settle(controls.flyTo({ lat: 0, lon: 0, altitude: 5000, duration: 0 }));
				url = new URL(shared);
				const restoring = navigation.restore();
				await Promise.resolve();
				step(1);
				await restoring;
				for (let i = 0; i < 60; i++) step(16);
				const restored = controls.view();
				expect(restored.lat).toBeCloseTo(original.lat, 4);
				expect(restored.lon).toBeCloseTo(original.lon, 4);
				expect(restored.altitude).toBeCloseTo(original.altitude, 3);
				expect(restored.tilt).toBeCloseTo(0, 4);
				expect(clock.playing).toBe(false);
				expect(data.openStorm).toHaveBeenCalledTimes(fresh ? 2 : 1);
			}
		} finally { navigation.dispose(); replay.dispose(); }
	});

	it.each([16 / 9, 9 / 16].flatMap((aspect) => [false, true].map((completed) => ({ aspect, completed }))))(
		'reframes on reload after moving the camera at aspect $aspect (approach completed: $completed)', async ({ aspect, completed }) => {
			camera.fov = 35;
			camera.aspect = aspect;
			camera.updateProjectionMatrix();
			controls.resize();
			let url = new URL(`https://scintille.app/?storm=${fixture.storm.slug}&speed=60`);
			const session = () => {
				const clock = new SceneClock(() => time);
				const data = {
					openStorm: async () => { clock.replay(Date.parse(fixture.storm.t_start), 60); return fixture as StormDetail; },
					live: async () => { clock.live(); },
				};
				const replay = new StormReplay(data, clock, controls, 'https://feed.test/', () => ({ fov: camera.fov, aspect }));
				const navigation = new ReplayNavigation(replay, clock, controls, {
					url: () => url, write: (next) => { url = next; }, onPop: () => () => {},
				});
				return { navigation, replay, dispose: () => { navigation.dispose(); replay.dispose(); } };
			};
			const first = session();
			try {
				const opening = first.navigation.restore();
				await Promise.resolve();
				if (completed) {
					step(2800);
					await opening;
					drag(-120, { button: 2 });
				} else {
					step(1000);
					pointerDown();
					await opening;
				}
				expect(url.searchParams.has('view')).toBe(false);
			} finally { first.dispose(); }
			controls.dispose();
			const fake = fakeElement();
			controls = createGlobeControls(camera, fake.element, R, { now: () => time });
			controls.resize();
			const fresh = session();
			try {
				let arrived = false;
				const restoring = fresh.navigation.restore().then(() => { arrived = true; });
				await Promise.resolve();
				const start = camera.position.clone();
				step(1400);
				await Promise.resolve();
				expect(arrived).toBe(false);
				expect(camera.position.distanceTo(start)).toBeGreaterThan(0.01);
				step(1400);
				await restoring;
				expect(controls.view().altitude).toBeCloseTo(frameStorm(fixture.bounds, 35, aspect).altitude, 1);
				expect(controls.view().tilt).toBeCloseTo(REPLAY_FRAME.tilt, 4);
				expect(url.searchParams.has('view')).toBe(false);
			} finally { fresh.dispose(); }
	});

	it('finishes immediately when already at the requested pose, but reframes a changed heading', async () => {
		const target = { lat: 28.5, lon: -81.3, altitude: 500, tilt: 12, duration: 2800 };
		await settle(controls.flyTo({ ...target, duration: 0 }));
		const position = camera.position.clone();
		const rotation = camera.quaternion.clone();
		expect(controls.isAt(target)).toBe(true);
		const unchanged = controls.flyTo(target);
		step(0);
		await expect(unchanged).resolves.toBe(true);
		expect(camera.position.distanceTo(position)).toBeLessThan(1e-6);
		expect(camera.quaternion.angleTo(rotation)).toBeLessThan(1e-6);
		fire('pointerdown', { button: 2 });
		fire('pointermove', { button: 2, clientX: 100 });
		fire('pointerup', { button: 2, clientX: 100 });
		expect(controls.view()).toMatchObject({ lat: expect.closeTo(target.lat, 4), lon: expect.closeTo(target.lon, 4),
			altitude: expect.closeTo(target.altitude, 4), tilt: expect.closeTo(target.tilt, 4) });
		expect(camera.quaternion.angleTo(rotation)).toBeGreaterThan(0.1);
		expect(controls.isAt(target)).toBe(false);
		let arrived = false;
		const reframing = controls.flyTo(target).then(() => { arrived = true; });
		step(0);
		await Promise.resolve();
		expect(arrived).toBe(false);
		step(2800);
		await reframing;
		expect(camera.quaternion.angleTo(rotation)).toBeLessThan(1e-6);
	});

	const settle = async (flight: Promise<boolean>) => {
		step(1);
		await flight;
	};
});
