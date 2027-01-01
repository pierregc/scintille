import {
	AddEquation,
	AdditiveBlending,
	BufferAttribute,
	Color,
	CustomBlending,
	MaxEquation,
	OneFactor,
	OneMinusSrcColorFactor,
	DynamicDrawUsage,
	HalfFloatType,
	InstancedBufferGeometry,
	InstancedInterleavedBuffer,
	InterleavedBufferAttribute,
	Mesh,
	OrthographicCamera,
	Points,
	Scene,
	ShaderMaterial,
	type Camera,
	RedFormat,
	type Texture,
	Vector2,
	Vector3,
	Vector4,
	WebGLRenderTarget,
	type WebGLRenderer,
} from 'three';
import { type Clouds, cloudShellRadius } from '../clouds';
import { browserStorage, type PreferenceStorage } from '../clouds/preference';
import { sunDirection } from '../sun';
import { lookedAt } from '../surface';
import { type FlashRing, NO_DELAY, type SourceDelays } from '../live';
import { assertDisplayMinutes, DISPLAY_MINUTES, displayMs, OPENING_MS, openingWindow, readDisplayMinutes, writeDisplayMinutes } from './display';
import { type AgeField, createAgeField } from './age-field';
import { type AgeLook, readAgeLook } from './age-looks';
import { CHANNEL, flashSeed } from './channel';
import { ChannelPool, POOL_FLASHES, SEGMENT_STRIDE } from './channel-pool';
import { DENSITY, flashLot, followShare, heroShare, heroTarget, replayTarget } from './density';
import { inArea, type ViewArea } from './view-area';
import { segmentGeometry } from './ribbon';
import { ribbonFragment, ribbonVertex } from './ribbon.glsl';
import { FLASH_STRIDE, FlashInstances } from './instances';
import { lightMapFragmentShader, lightMapVertexShader } from './light-map.glsl';
import { lightningFragmentShader, lightningVertexShader } from './lightning.glsl';
import { FlashPlayback } from './playback';
import { flickerLength, MAX_LIFE, PROFILE } from './profile';
import { faceOnShare, farness, maxBlendShare, PHONE, viewScale, ZOOM } from './zoom';

export { DISPLAY_MINUTES } from './display';
export { FlashInstances } from './instances';

const EARTH_RADIUS_KM = 6371;
export const CLOUD_TOP_KM = 12;

export interface LightningOptions {
	radius?: number;
	/** Flashes kept on the GPU around the playhead; defaults to the ring's capacity. */
	capacity?: number;
	/** Where the display duration persists; null keeps it in memory only. */
	storage?: PreferenceStorage | null;
	/** Equirectangular flash light map width, for clouds lit from inside; 0 disables it. */
	lightMapWidth?: number;
	/** Opacity of the cloud layer (`Clouds.opacity`), which hides or veils channels; without it they are veiled as if in a cloud. */
	clouds?: Clouds['opacity'];
	/** Phone screen: sizes as on a 1080 CSS px tall view and dimmer glows near the floor (`PHONE`). */
	phone?: boolean;
}

/** Glow of recent flashes over an equirectangular window: centre longitude and latitude, half extents, radians. */
export interface FlashLight {
	map: Texture;
	window: Vector4;
}

/**
 * Sampling of a storm view this frame: `alive` flashes within their flicker or fade, `drawn` those of them in
 * the sample, `load` the estimate of `alive` the share is sized by (`aliveLoad`), the applied `share` of the
 * lots and its `target`, and `channels` holding a slot in the pool.
 */
export interface LightningStats {
	alive: number;
	drawn: number;
	load: number;
	share: number;
	target: number;
	channels: number;
}

export interface Lightning {
	mesh: Mesh;
	/**
	 * Uploads new flashes and sets the scene time (UTC ms) flashes are aged against, each source `delays`
	 * behind; `speed` is the replay speed, which flickers never follow and which sizes the sample of flashes
	 * a storm view draws in full (`DENSITY`).
	 */
	setTime(utcMs: number, delays?: SourceDelays, speed?: number): void;
	/** Share of the lots drawn in full this frame, 1 for every flash; the sound follows it. */
	readonly heroShare: number;
	readonly stats: LightningStats;
	/** Flashes shown on the globe overview, minutes of scene time, coloured by age; 0 shows each alone. */
	readonly displayMinutes: number;
	/** Past flashes drawn this frame, ms of scene time: `displayMinutes` but in a storm view, and while a new choice opens. */
	readonly shownMs: number;
	/** How flashes change colour as they age. */
	ageLook: AgeLook;
	/** Changes the flashes shown, from the data already loaded, and remembers the choice. */
	setDisplayMinutes(minutes: number): void;
	/** A storm view shows each flash alone, whatever the choice. */
	stormView: boolean;
	/** A replay outside a storm view: its flashes are sampled too, on those in view. */
	freeReplay: boolean;
	/** Low enough for the map: a free replay blends its glows as a storm view does. */
	closeUp: boolean;
	/** Ground around the centre of the view and the farthest one on screen (`reachKm`), or null for the whole globe; channels are built only there. */
	view: (ViewArea & { reachKm: number }) | null;
	/** Km per CSS px at the camera height; gates channel builds and, in a storm view, the glow blend (max below `ZOOM.floorKmPerPx`). */
	viewKmPerPx: number;
	/** Whether the cloud light shows; without it the glow keeps `ZOOM.glowLevel` near the floor. */
	cloudLit: boolean;
	/** Share of the veil clouds put over channels below them: 1 on the globe, `VEIL.crisp` over the map. */
	veilShown: number;
	/** Share of the map shown in place of the globe: flashes keep their full light over it. */
	mapShown: number;
	/** Null when disabled. */
	light: FlashLight | null;
	/** Redraws the light map around what `camera` looks at; call once per frame before the main render. */
	renderLightMap(renderer: WebGLRenderer, camera: Camera): void;
	/** Redraws the past flashes coloured by age; call once per frame before the main render. */
	renderAges: AgeField['render'];
	dispose(): void;
}

/** A uniform shape of its own, so V8 keeps `value` a double in place instead of boxing it every frame. */
class NumberUniform {
	value = 0.5;
}

/** Age at the last colour: the longest choice, s. */
const AGE_WINDOW_S = displayMs(Math.max(...DISPLAY_MINUTES)) / 1000;

/** Seconds for the channel halo to fade in or out when the channel count crosses its budget. */
const HALO_FADE = 0.25;

/** Beyond this zoom, km per CSS px, even the largest flash has no readable channel. */
const CHANNEL_VIEW_KM_PER_PX = (CHANNEL.lengthScale * 25) / 6;

/** Channels start this far outside the screen, km, about the longest one. */
const CHANNEL_MARGIN_KM = 60;

/** A storm view shows the newest this many flashes while every flash is drawn in full (share 1), older ones fading within `BUDGET_FADE` wall clock seconds; otherwise it caps only the points outside the sample (`pointBudgetFrom`). */
export const STORM_VIEW_FLASHES = 500;
const BUDGET_FADE = 0.15;

/**
 * Overlapping flashes add up on the globe. A storm view shows a minute of flashes at once at 60×:
 * near the floor the brightest glow sets each pixel, so a cell never piles up into white; from
 * `ZOOM.floorKmPerPx` glows screen-blend, so points still accumulate softly and show on sunlit
 * clouds, and in between a screen-blended twin fades in under them (`maxBlendShare`). The cloud
 * light keeps the brightest flash at each point.
 */
function blendFlashes(material: ShaderMaterial, mode: 'add' | 'max' | 'screen'): void {
	material.blending = mode === 'add' ? AdditiveBlending : CustomBlending;
	material.blendEquation = mode === 'max' ? MaxEquation : AddEquation;
	material.blendSrc = OneFactor;
	material.blendDst = mode === 'screen' ? OneMinusSrcColorFactor : OneFactor;
}

/** All flashes of the ring in one instanced draw call, aged on the GPU. */
export function createLightning(
	ring: FlashRing,
	{ radius = 1, capacity = ring.capacity, storage = browserStorage(), lightMapWidth = 1024, clouds, phone = false }: LightningOptions = {},
): Lightning {
	let displayMinutes = readDisplayMinutes(storage);
	let stormView = false;
	let freeReplay = false;
	let closeUp = false;
	let view: Lightning['view'] = null;
	/** Whether a sample of the flashes is drawn when many are lit at once. */
	const samples = () => stormView || freeReplay;
	/** Whether each flash shows alone instead of adding up. */
	const alone = () => samples() && (stormView || closeUp);
	const shownMinutes = () => (stormView ? 0 : displayMinutes);
	const playback = new FlashPlayback();
	const geometry = new InstancedBufferGeometry();
	geometry.setAttribute(
		'position',
		new BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3),
	);
	geometry.setIndex([0, 1, 2, 0, 2, 3]);

	const instances = new FlashInstances(
		ring,
		capacity,
		(start, count) => {
			buffer.addUpdateRange(start * FLASH_STRIDE, count * FLASH_STRIDE);
			buffer.needsUpdate = true;
		},
		displayMs(displayMinutes),
	);
	const buffer = new InstancedInterleavedBuffer(instances.data, FLASH_STRIDE).setUsage(DynamicDrawUsage);
	let drawnFrom = -1;
	/** Draws `count` flashes of the buffer from `start`: the ones faded out or still to play cost nothing. */
	const drawFrom = (start: number, count: number) => {
		geometry.instanceCount = count;
		if (start === drawnFrom) return;
		drawnFrom = start;
		const at = start * FLASH_STRIDE;
		geometry.setAttribute('flash', new InterleavedBufferAttribute(buffer, 4, at));
		geometry.setAttribute('flashShape', new InterleavedBufferAttribute(buffer, 4, at + 4));
		geometry.setAttribute('flashLook', new InterleavedBufferAttribute(buffer, 3, at + 8));
	};
	drawFrom(0, 0);

	const time = new NumberUniform();
	const speed = new NumberUniform();
	const pivot = new NumberUniform();
	const pivotSpeed = new NumberUniform();
	const budgetFrom = new NumberUniform();
	const budgetFade = new NumberUniform();
	const lightBudgetFrom = new NumberUniform();
	lightBudgetFrom.value = -1e6;
	const sample = new NumberUniform();
	sample.value = 1;
	const pointBudgetFrom = new NumberUniform();
	pointBudgetFrom.value = -1e6;
	const scale = new NumberUniform();
	scale.value = 1;
	const nearGlowLevel = new NumberUniform();
	const phoneLevel = phone ? PHONE.nearLevel : 1;
	let cloudLit = false;
	const applyCloudLit = (lit: boolean) => {
		cloudLit = lit && lightMapWidth > 0;
		nearGlowLevel.value = (cloudLit ? ZOOM.nearGlowLevel : ZOOM.glowLevel) * phoneLevel;
	};
	applyCloudLit(true);
	const screenWeight = new NumberUniform();
	const mapShown = new NumberUniform();
	mapShown.value = 0;
	const cloudDefines = clouds ? { ...clouds.defines, CLOUDS: '' } : {};
	const material = new ShaderMaterial({
		vertexShader: lightningVertexShader,
		fragmentShader: lightningFragmentShader,
		uniforms: {
			time,
			speed,
			pivot,
			pivotSpeed,
			budgetFrom,
			budgetFade,
			duration: { value: 0 },
			radius: { value: radius },
			lift: { value: CLOUD_TOP_KM / EARTH_RADIUS_KM },
			kmToWorld: { value: radius / EARTH_RADIUS_KM },
			viewportHeight: { value: 1 },
			viewScale: scale,
			nearGlowLevel,
			glowLevel: { value: ZOOM.glowLevel * phoneLevel },
			blendWeight: { value: 1 },
			flicker: { value: 1 },
			haloStrength: { value: 1 },
			heroShare: sample,
			mapShown,
			pointBudgetFrom,
			sunDirection: { value: new Vector3(1, 0, 0) },
			exposure: { value: 1.6 },
			color: { value: new Color('#e4ebff') },
			cloudShell: { value: cloudShellRadius(radius) },
			...clouds?.uniforms,
		},
		defines: cloudDefines,
		blending: AdditiveBlending,
		transparent: true,
		premultipliedAlpha: true,
		depthWrite: false,
	});

	const channels = new ChannelPool(ring, POOL_FLASHES, (start, count) => {
		channelBuffer.addUpdateRange(start * SEGMENT_STRIDE, count * SEGMENT_STRIDE);
		channelBuffer.needsUpdate = true;
	});
	const channelBuffer = new InstancedInterleavedBuffer(channels.data, SEGMENT_STRIDE).setUsage(DynamicDrawUsage);
	const channelGeometry = segmentGeometry();
	for (const [name, offset] of [['segA', 0], ['segB', 4], ['segC', 8], ['flash', 12], ['flashShape', 16], ['flashLook', 20]] as const) {
		channelGeometry.setAttribute(name, new InterleavedBufferAttribute(channelBuffer, name === 'flashLook' ? 3 : 4, offset));
	}
	channelGeometry.instanceCount = 0;
	const poolShift = new NumberUniform();
	const veilShown = new NumberUniform();
	veilShown.value = 1;
	const pixelRatio = { value: 1 };
	// Channel cores add to what is behind them, so they stay visible over a lit cloud; halos keep the brightest.
	const ribbon = (halo: number) =>
		new ShaderMaterial({
			vertexShader: ribbonVertex,
			fragmentShader: ribbonFragment,
			uniforms: {
				...material.uniforms,
				poolShift,
				veilShown,
				pixelRatio,
				viewport: { value: viewport },
				halo: { value: halo },
				color: { value: new Color(halo ? '#c4cdff' : '#eef2ff') },
			},
			defines: { ...cloudDefines },
			transparent: true,
			premultipliedAlpha: true,
			depthWrite: false,
			blending: halo ? CustomBlending : AdditiveBlending,
			blendEquation: MaxEquation,
			blendSrc: OneFactor,
			blendDst: OneFactor,
		});
	const viewport = new Vector2(1, 1);
	const channelMaterial = ribbon(0);
	const haloMaterial = ribbon(1);
	const channelMesh = new Mesh(channelGeometry, channelMaterial);
	channelMesh.frustumCulled = false;
	channelMesh.onBeforeRender = (renderer) => {
		renderer.getSize(viewport);
		viewport.multiplyScalar(0.5 / viewScale(viewport.y, phone));
		pixelRatio.value = renderer.getPixelRatio();
	};
	const haloMesh = new Mesh(channelGeometry, haloMaterial);
	haloMesh.frustumCulled = false;
	haloMesh.renderOrder = 2;
	channelMesh.renderOrder = 3;
	haloMesh.onBeforeRender = channelMesh.onBeforeRender;

	const lightMap = lightMapWidth > 0
		? createLightMap(geometry, material, lightBudgetFrom, lightMapWidth, radius, LIGHT_WINDOW.nearLevel * (phone ? PHONE.nearLevel : 1), (facing) => faceOnShare(facing, viewKmPerPx * scale.value))
		: null;

	const reducedMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : undefined;
	const applyMotion = () => {
		material.uniforms.flicker.value = reducedMotion?.matches ? 0 : 1;
	};
	applyMotion();
	reducedMotion?.addEventListener('change', applyMotion);

	const mesh = new Mesh(geometry, material);
	mesh.frustumCulled = false;
	mesh.renderOrder = 1;
	// Drawn just before the max-blended glow while a storm view crosses from max to screen blending.
	const screenMaterial = new ShaderMaterial({
		vertexShader: lightningVertexShader,
		fragmentShader: lightningFragmentShader,
		uniforms: { ...material.uniforms, blendWeight: screenWeight },
		defines: cloudDefines,
		transparent: true,
		premultipliedAlpha: true,
		depthWrite: false,
	});
	blendFlashes(screenMaterial, 'screen');
	const screenMesh = new Mesh(geometry, screenMaterial);
	screenMesh.frustumCulled = false;
	screenMesh.renderOrder = 0.5;
	screenMesh.visible = false;
	const ages = createAgeField(geometry, buffer, material.uniforms, readAgeLook(storage));
	ages.mesh.layers = mesh.layers;
	mesh.add(channelMesh, haloMesh, screenMesh, ages.mesh);
	haloMesh.layers = mesh.layers;
	channelMesh.layers = mesh.layers;
	screenMesh.layers = mesh.layers;
	const size = new Vector2();
	mesh.onBeforeRender = (renderer) => {
		const height = renderer.getSize(size).y;
		material.uniforms.viewportHeight.value = height;
		scale.value = viewScale(height, phone);
	};
	screenMesh.onBeforeRender = mesh.onBeforeRender;

	let shownMs = displayMs(displayMinutes);
	let opening: { from: number; start: number } | undefined;
	/** `eased`: older flashes come in, or leave, from the most recent to the oldest. */
	const applyDisplay = (eased = false) => {
		opening = eased && !reducedMotion?.matches && Number.isFinite(lastTime) ? { from: shownMs, start: performance.now() } : undefined;
		if (!opening) shownMs = displayMs(shownMinutes());
	};
	let share = 1;
	let load = 0;
	let target = Infinity;
	let sampled = false;
	let straddled = false;
	let lastTime = Number.NaN;
	let lastDelays = NO_DELAY;
	let lastWall = Number.NaN;
	let viewKmPerPx = 0;
	let blend: 'add' | 'max' | 'screen' = 'add';
	const applyBlend = () => {
		const maxShare = alone() ? maxBlendShare(viewKmPerPx * scale.value) : 0;
		const mode = !alone() ? 'add' : maxShare > 0 ? 'max' : 'screen';
		if (mode !== blend) {
			blend = mode;
			blendFlashes(material, mode);
		}
		// Max over a screen sum weighted by 1 - share: pure max at 1, pure screen at 0, a lone glow on the dark unchanged between.
		screenMesh.visible = mode === 'max' && maxShare < 1;
		screenWeight.value = 1 - maxShare;
	};

	return {
		mesh,
		setTime(utcMs, delays, replaySpeed = 1) {
			playback.update(utcMs, replaySpeed);
			lastTime = utcMs;
			lastDelays = delays ?? NO_DELAY;
			material.uniforms.sunDirection.value.set(...sunDirection(new Date(utcMs)));
			const chosenMs = displayMs(shownMinutes());
			if (opening) {
				const t = (performance.now() - opening.start) / OPENING_MS;
				shownMs = openingWindow(opening.from, chosenMs, t);
				if (t >= 1) opening = undefined;
			}
			instances.lookbackMs = Math.max(chosenMs, shownMs, playback.span(MAX_LIFE, utcMs));
			instances.sync(utcMs, delays);
			const lit = instances.window(utcMs - playback.span(MAX_LIFE, utcMs), utcMs);
			drawFrom(lit.start, lit.count);
			time.value = (utcMs - instances.origin) / 1000;
			ages.update(shownMs / 1000, AGE_WINDOW_S, shownMs > 0 ? instances.ranges(utcMs - shownMs, utcMs) : []);
			speed.value = playback.speed;
			pivot.value = Number.isFinite(playback.pivot) ? (playback.pivot - instances.origin) / 1000 : -1e9;
			pivotSpeed.value = playback.pivotSpeed;
			const now = performance.now();
			const first = !Number.isFinite(lastWall);
			const dt = first ? 0 : (now - lastWall) / 1000;
			lastWall = now;
			const step = first ? HALO_FADE : Math.min(dt, HALO_FADE);
			// At replay speed thousands of flashes are lit at once: a seeded sample of them is drawn in full, every flash lights the cloud.
			const sampling = samples();
			// Without a lit cloud to carry the others, the sample grows with the ground in view.
			target = !sampling ? Infinity : stormView && cloudLit ? heroTarget(playback.speed) : replayTarget(playback.speed, farness(viewKmPerPx * scale.value));
			load = sampling ? aliveLoad(ring, utcMs, playback.span(DENSITY.aliveWindow, utcMs), DENSITY.aliveWindow, stormView ? null : view) : 0;
			// While the alive window holds flashes from before a speed change, and on the frame it leaves them, the load tracks the flashes alive frame by frame: so does the share.
			const straddling = playback.straddles(DENSITY.aliveWindow, utcMs);
			const wanted = heroShare(target, load);
			// Flashes loaded after a seek come all at once: the sample shrinks without waiting.
			share = followShare(share, wanted, dt, playback.jumped || straddling || straddled || sampling !== sampled || wanted < share / 2);
			straddled = straddling;
			sampled = sampling;
			sample.value = share;
			// The sample is the budget: the cap on the newest flashes binds every flash while all are drawn, and only the points outside the sample otherwise.
			const from = stormView ? budgetStart(ring, utcMs, STORM_VIEW_FLASHES) : Number.NEGATIVE_INFINITY;
			const fromS = Number.isFinite(from) ? (from - instances.origin) / 1000 : -1e6;
			budgetFrom.value = share === 1 ? fromS : -1e6;
			// A free replay draws nothing outside its sample.
			pointBudgetFrom.value = share === 1 ? -1e6 : stormView ? fromS : 1e9;
			const lightFrom = stormView ? budgetStart(ring, utcMs, DENSITY.lightMapCeiling) : Number.NEGATIVE_INFINITY;
			lightBudgetFrom.value = Number.isFinite(lightFrom) ? (lightFrom - instances.origin) / 1000 : -1e6;
			budgetFade.value = BUDGET_FADE * playback.speed;
			channels.sync(utcMs, playback, delays, viewKmPerPx * scale.value < CHANNEL_VIEW_KM_PER_PX, share, view && { ...view, radiusKm: view.reachKm + CHANNEL_MARGIN_KM });
			channelGeometry.instanceCount = channels.count;
			poolShift.value = Number.isFinite(channels.origin) ? (channels.origin - instances.origin) / 1000 : 0;
			const haloTarget = channels.flashes <= CHANNEL.haloCapacity ? 1 : 0;
			const halo = material.uniforms.haloStrength;
			if (haloTarget > halo.value) halo.value = Math.min(1, halo.value + step / HALO_FADE);
			else if (haloTarget < halo.value) halo.value = Math.max(0, halo.value - step / HALO_FADE);
			haloMesh.visible = halo.value > 0;
		},
		get heroShare() {
			return share;
		},
		get stats() {
			const { alive, drawn } = Number.isFinite(lastTime) ? sampleCount(ring, lastTime, playback, lastDelays, share) : { alive: 0, drawn: 0 };
			return { alive, drawn, load, share, target, channels: channels.flashes };
		},
		get viewKmPerPx() {
			return viewKmPerPx;
		},
		set viewKmPerPx(kmPerPx) {
			viewKmPerPx = kmPerPx;
			applyBlend();
		},
		get veilShown() {
			return veilShown.value;
		},
		set veilShown(share) {
			veilShown.value = share;
		},
		get mapShown() {
			return mapShown.value;
		},
		set mapShown(share) {
			mapShown.value = share;
		},
		get cloudLit() {
			return cloudLit;
		},
		set cloudLit(lit) {
			applyCloudLit(lit);
		},
		get displayMinutes() {
			return displayMinutes;
		},
		setDisplayMinutes(minutes) {
			assertDisplayMinutes(minutes);
			displayMinutes = minutes;
			applyDisplay(!stormView);
			applyBlend();
			writeDisplayMinutes(storage, minutes);
		},
		get freeReplay() {
			return freeReplay;
		},
		set freeReplay(on) {
			freeReplay = on;
			applyBlend();
		},
		get closeUp() {
			return closeUp;
		},
		set closeUp(on) {
			closeUp = on;
			applyBlend();
		},
		get view() {
			return view;
		},
		set view(area) {
			view = area;
		},
		get shownMs() {
			return shownMs;
		},
		get ageLook() {
			return ages.look;
		},
		set ageLook(look) {
			ages.look = look;
		},
		get stormView() {
			return stormView;
		},
		set stormView(on) {
			if (on === stormView) return;
			stormView = on;
			applyDisplay();
			applyBlend();
			lightMap?.blend(on);
		},
		light: lightMap?.light ?? null,
		renderLightMap(renderer, camera) {
			lightMap?.render(renderer, camera);
		},
		renderAges: ages.render,
		dispose() {
			lightMap?.dispose();
			ages.dispose();
			reducedMotion?.removeEventListener('change', applyMotion);
			haloMaterial.dispose();
			screenMaterial.dispose();
			channelGeometry.dispose();
			channelMaterial.dispose();
			geometry.dispose();
			material.dispose();
		},
	};
}

export const LIGHT_WINDOW = {
	/** Half height of the window over the camera height. */
	heightScale: 3,
	/** Splat radius over the observed radius: the patch ends at the footprint near the floor, wider from afar; and the splat floor far away, km. */
	nearSplat: 1.3,
	farSplat: 3,
	farSpreadKm: 150,
	/** Cloud light level near the floor, so channels still read over the lit cloud. */
	nearLevel: 0.35,
} as const;

/** Ring index (oldest = 0) after the last flash played by `time`. */
function playedBy(ring: FlashRing, time: number): number {
	let lo = 0;
	let hi = ring.size;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (ring.time[ring.slot(mid)] <= time) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/** Scene time (UTC ms) of the `count`-th newest flash played by `now`, or -Infinity when fewer have played. */
export function budgetStart(ring: FlashRing, now: number, count: number): number {
	const lo = playedBy(ring, now);
	return lo > count ? ring.time[ring.slot(lo - count)] : Number.NEGATIVE_INFINITY;
}

/** Flashes played within the `spanMs` of scene time up to `now`. */
export function aliveCount(ring: FlashRing, now: number, spanMs: number): number {
	return playedBy(ring, now) - playedBy(ring, now - spanMs);
}


/** Flashes looked at to estimate the load of a frame, at most. */
const LOAD_SAMPLES = 1 << 13;

/**
 * Flashes within their flicker or fade at once, estimated from those played within the `spanMs` of scene
 * time up to `now`, which cover `seconds` of wall clock time: each counts for its flicker and fade over
 * those seconds, so a storm of long flashes keeps more lit than one of short ones at the same rate.
 * With an `area`, only the flashes inside it count. Past `LOAD_SAMPLES` flashes, one in a few counts for all.
 */
export function aliveLoad(ring: FlashRing, now: number, spanMs: number, seconds: number, area: ViewArea | null = null): number {
	const to = playedBy(ring, now);
	const from = playedBy(ring, now - spanMs);
	const step = Math.max(1, Math.ceil((to - from) / LOAD_SAMPLES));
	const oldest = ring.written - ring.size;
	let life = 0;
	// The same flashes are counted from one frame to the next, so the estimate does not flicker.
	for (let i = from + ((step - ((oldest + from) % step)) % step); i < to; i += step) {
		const s = ring.slot(i);
		if (!area || inArea(area, ring.lat[s], ring.lon[s])) life += flickerLength(ring.durationMs[s]) + CHANNEL.fade;
	}
	return (life * step) / seconds;
}

/** Flashes within their flicker or fade at `now`, each source `delays` behind, and those of them whose lot is under `share`. */
export function sampleCount(ring: FlashRing, now: number, playback: FlashPlayback, delays: SourceDelays, share: number): { alive: number; drawn: number } {
	const to = playedBy(ring, now - delays.min);
	let alive = 0;
	let drawn = 0;
	for (let i = playedBy(ring, now - playback.span(PROFILE.maxFlicker + CHANNEL.fade, now) - delays.max); i < to; i++) {
		const s = ring.slot(i);
		const at = ring.time[s] + delays.ms[ring.source[s]];
		if (at > now || playback.age(at, now) >= flickerLength(ring.durationMs[s]) + CHANNEL.fade) continue;
		alive++;
		if (share >= 1 || flashLot(flashSeed(ring.time[s], ring.lat[s], ring.lon[s]), ring.intensity[s], ring.durationMs[s], ring.areaKm2[s]) < share) drawn++;
	}
	return { alive, drawn };
}

/** Light map window around `target` (radians) for a camera `heightKm` above the ground: centre longitude and latitude, half extents. */
export function lightWindow(target: { lat: number; lon: number }, heightKm: number, out = new Vector4()): Vector4 {
	const halfLat = Math.min(Math.PI / 2, (LIGHT_WINDOW.heightScale * heightKm) / EARTH_RADIUS_KM);
	const lat = Math.min(Math.max(target.lat, -Math.PI / 2 + halfLat), Math.PI / 2 - halfLat);
	// Wide enough at the poleward edge too, up to the whole circle at a pole.
	const halfLon = Math.min(Math.PI, (2 * halfLat) / Math.max(Math.cos(Math.abs(lat) + halfLat), 1e-3));
	return out.set(target.lon, lat, halfLon, halfLat);
}


/** Renders the flashes into an equirectangular glow map around what the camera looks at, wrapped at the antimeridian. */
function createLightMap(flashGeometry: InstancedBufferGeometry, flashes: ShaderMaterial, budgetFrom: NumberUniform, width: number, radius: number, nearLevel: number, faceOn: (facing: number) => number) {
	const target = new WebGLRenderTarget(width, width / 2, { type: HalfFloatType, format: RedFormat, depthBuffer: false });
	const geometry = new InstancedBufferGeometry();
	geometry.setAttribute('position', new BufferAttribute(new Float32Array(3), 3));
	const { time, duration, flicker, speed, pivot, pivotSpeed, budgetFade } = flashes.uniforms;
	const bounds = new Vector4(0, 0, Math.PI, Math.PI / 2);
	const splat = { value: LIGHT_WINDOW.farSplat as number };
	const level = { value: 1 };
	const spread = { value: LIGHT_WINDOW.farSpreadKm as number };
	const minSplat = { value: 0 };
	const scene = new Scene();
	const camera = new OrthographicCamera();
	const materials = [0, 1].map(
		(wrap) =>
			new ShaderMaterial({
				vertexShader: lightMapVertexShader,
				fragmentShader: lightMapFragmentShader,
				uniforms: {
					time,
					duration,
					flicker,
					speed,
					pivot,
					pivotSpeed,
					budgetFrom,
					budgetFade,
					window: { value: bounds },
					splat,
					level,
					spreadKm: spread,
					minSplatKm: minSplat,
					wrap: { value: wrap },
					mapSize: { value: new Vector2(width, width / 2) },
				},
				blending: AdditiveBlending,
				depthTest: false,
				depthWrite: false,
			}),
	);
	for (const material of materials) {
		const points = new Points(geometry, material);
		points.frustumCulled = false;
		scene.add(points);
	}
	const clearColor = new Color();
	const eye = new Vector3();
	const forward = new Vector3();
	const point = new Vector3();
	const aim = { lat: 0, lon: 0 };
	return {
		target,
		light: { map: target.texture, window: bounds },
		blend(alone: boolean) {
			for (const material of materials) blendFlashes(material, alone ? 'max' : 'add');
		},
		render(renderer: WebGLRenderer, view: Camera) {
			view.getWorldPosition(eye);
			view.getWorldDirection(forward);
			const height = Math.max(0, eye.length() - radius);
			lookedAt(eye, forward, radius, point);
			aim.lat = Math.asin(Math.min(1, Math.max(-1, point.y)));
			aim.lon = Math.atan2(-point.z, point.x);
			lightWindow(aim, (height / radius) * EARTH_RADIUS_KM, bounds);
			const whole = bounds.w / (Math.PI / 2);
			splat.value = LIGHT_WINDOW.nearSplat + (LIGHT_WINDOW.farSplat - LIGHT_WINDOW.nearSplat) * whole;
			level.value = (nearLevel + (1 - nearLevel) * whole) * faceOn(-forward.dot(point));
			spread.value = LIGHT_WINDOW.farSpreadKm * whole * whole;
			minSplat.value = (4 * bounds.w * EARTH_RADIUS_KM) / (width / 2);
			const previous = renderer.getRenderTarget();
			renderer.getClearColor(clearColor);
			const clearAlpha = renderer.getClearAlpha();
			renderer.setRenderTarget(target);
			renderer.setClearColor(0x000000, 0);
			renderer.clear(true, false, false);
			for (const name of ['flash', 'flashShape', 'flashLook']) geometry.setAttribute(name, flashGeometry.getAttribute(name));
			geometry.instanceCount = flashGeometry.instanceCount;
			if (geometry.instanceCount > 0) renderer.render(scene, camera);
			renderer.setClearColor(clearColor, clearAlpha);
			renderer.setRenderTarget(previous);
		},
		dispose() {
			target.dispose();
			geometry.dispose();
			materials.forEach((m) => m.dispose());
		},
	};
}
