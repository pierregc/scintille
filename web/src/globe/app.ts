import { Matrix4, PerspectiveCamera, Scene, Vector2, Vector3, WebGLRenderer } from 'three';
import type { Text } from '../i18n/text';
import { BUILD } from '../version';
import { asked } from '../visits/asked';
import { SceneData } from './archive';
import { FlashDays } from './archive/days';
import { atmosphereParameters, createAtmosphere } from './atmosphere';
import { SceneClock } from './clock';
import { cloudShellRadius, type Clouds, createClouds } from './clouds';
import { disposeFrame, emptyCloudFrame, loadCloudFrame } from './clouds/frame';
import { ArchiveCloudFeed } from './clouds/archive';
import { createColdTops } from './clouds/cold-tops';
import { createCloudDetail } from './clouds/detail';
import type { StyleBounds } from './clouds/bounds';
import { createCloudVolume, type CloudVolume } from './clouds/volume';
import { attachDevClouds } from './clouds/dev';
import { CloudFeed, LIVE_CLOUD_FRAMES } from './clouds/feed';
import { CloudPlayback } from './clouds/playback';
import { createGlobeControls, type GlobeControls } from './controls';
import { createCoverage } from './coverage';
import { createCyclones, type CyclonesLayer } from './cyclones';
import { cloudTime } from './cyclones/track';
import { attachCoverageLabel, surfacePoint } from './coverage/label';
import { stormViewAt } from './coverage/map';
import { runDevFlights } from './dev-flight';
import { applyDevReplay } from './dev-replay';
import { isReplayFixture } from './dev-storm';
import { createEarth, surfaceRoot } from './earth';
import { StormFocus } from './focus';
import { ActiveFeed, pickCell } from './focus/active';
import { CAMERA_FLOOR_KM, type CameraView, FLIGHT, kmToWorld, worldToKm } from './flight';
import type { MapLayer } from './map/layer';
import { inMapRange, MAP, mapMode } from './map/mode';
import { CLOUD_TOP_KM, createLightning, type Lightning } from './lightning';
import { VEIL } from './lightning/veil';
import { groundReachKm } from './lightning/view-area';
import { bloomRadius, bloomStrength } from './lightning/zoom';
import { type FlashRing, LateFlashes, type LiveClient, type LiveClientOptions, LIVE_DELAYS, liveBaseUrl, NO_DELAY, type SourceDelays, startLiveFeed } from './live';
import { type FeedStatus, feedStatus } from './live/freshness';
import { clipPlanes } from './orbit';
import { BLOOM, createPostProcessing, type PostProcessing } from './post';
import { createRenderHandle, type RenderHandle } from './render/mode';
import type { RenderParams } from './render/params';
import { FramePacer, frameRate } from './pace';
import { FpsMonitor, guessTier, isPhone, lowerTier, PRESETS, type QualityTier, surfaceBudgetMb, tierFromSearch } from './quality';
import { observedTime } from './scene-time';
import { createStarfield } from './starfield';
import { glare, groundAlong, HUD_ANCHORS } from './glare';
import { latLonToVector, sunDirection } from './sun';
import { SURFACE_MODES, SurfaceDetail, surfaceFromSearch } from './detail';
import { StormReplay } from './replay';
import { StormTrack } from './replay/track';
import { ReplayNavigation } from './replay/navigation';
import { readFrameCheckpoint, type FrameCheckpoint } from './replay/checkpoint';
import { frameStorm } from './replay/framing';
import { createSound, type Sound } from './sound';
import { budgetPixelRatio } from './viewport';
import { CONTEXT_ATTRIBUTES } from './webgl';
import { WindFeed } from './wind/feed';
import { createWindLayer } from './wind/layer';
import { WIND_ENABLED } from './wind/preference';
import { CLOUD_ARCHIVE_RULES } from '../contract/cloud-archive';

function deviceHints(context: WebGL2RenderingContext) {
	const debug = context.getExtension('WEBGL_debug_renderer_info');
	const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
	return {
		gpu: debug ? String(context.getParameter(debug.UNMASKED_RENDERER_WEBGL)) : undefined,
		screenMin: Math.min(screen.width, screen.height),
		coarsePointer: matchMedia('(pointer: coarse)').matches,
		memoryGb: memory,
		cores: navigator.hardwareConcurrency,
	};
}

/** The camera now, whether a flight moves it and whether it is low enough for the map. */
export type CameraProbe = CameraView & { flying: boolean; inMapRange: boolean };

export interface GlobeApp {
	readonly flyTo: GlobeControls['flyTo'];
	readonly view: GlobeControls['view'];
	/** For the visit counters, which keep it in memory (ADR 0045). */
	probe(): CameraProbe;
	readonly clock: SceneClock;
	readonly data: SceneData;
	readonly replay: StormReplay;
	/** The storm the scene is about, in replay or picked on the live globe, and its following. */
	readonly focus: StormFocus;
	shareUrl(): string;
	readonly clouds: Clouds;
	readonly cloudFeed: CloudFeed;
	cloudStatus(): { settled: boolean; attribution: string | null };
	/** Wind look the viewer picked, null when off (ADR 0039). */
	readonly wind: Pick<WindFeed, 'look' | 'setLook' | 'attribution'>;
	/** Whether wind is drawn now. */
	windShown(): boolean;
	readonly sound: Sound;
	readonly lightning: Pick<Lightning, 'displayMinutes' | 'setDisplayMinutes' | 'stormView' | 'stats'>;
	/** Freshness of the live feed now. */
	feedStatus(): FeedStatus;
	/** Sunlit ground under the HUD now, 0 to 1. */
	glare(): number;
	/** Time of the newest flashes drawn, for the selected storm's sources if any: ages are measured from it. */
	observedTime(): number;
	/** Whether observations are loaded for this time; false means unknown, not an empty sky. */
	hasData(time: number): boolean;
	/** Earliest loaded observation window (UTC ms), or null. */
	dataStart(): number | null;
	/** UTC midnight of the first day travel in time can show, once the archive index is known. */
	archiveStart(): number | null;
	/** Internals for tools and the HUD flash counter. */
	readonly debug: { ring: FlashRing; client: LiveClient; delays(): SourceDelays; late: LateFlashes; quality(): string };
	/** Tropical cyclones shown now. */
	readonly cyclones?: Pick<CyclonesLayer, 'shown'>;
	/** Set in render mode only. */
	readonly render?: RenderHandle;
	/** Surface detail, switchable to the base textures in development and PR previews. */
	readonly surface?: SurfaceDetail;
	/** Map mode (ADR 0042), unless `?map=0`. */
	readonly map?: { mismatch(): number | null; shown(): boolean; loaded(): boolean; view: GlobeControls['view']; place: GlobeControls['place'] };
	/** Clouds in relief (ADR 0028), in development and PR previews only. */
	readonly cloudVolume?: { detail: boolean; coverage(): { width: number; height: number; values: Float32Array }; styleCheck(): StyleBounds };
	dispose(): void;
}

const RADIUS = 1;
/** What wakes the globe to its full frame rate. */
const MOVES = ['pointerdown', 'pointermove', 'wheel', 'keydown'];
const hudRay = new Vector3();
const EARTH_RADIUS_KM = 6371;
const FOV = 35;
const SHELLS = [
	cloudShellRadius(RADIUS),
	RADIUS + kmToWorld(CLOUD_TOP_KM, RADIUS),
	atmosphereParameters(RADIUS).atmosphereRadius,
];

export interface GlobeAppOptions {
	/** Offline rendering: fixed size and view, frames drawn on demand. */
	render?: RenderParams;
	/** Text and opening view of the page's language; without it, no cyclones and no map. */
	text?: Text;
	/** Label shown over areas without lightning data. */
	coverageLabel?: HTMLElement;
	/** Holder of the cyclone name tags. */
	cycloneLabels?: HTMLElement;
	/** Holder of the map drawn under the canvas. */
	mapHolder?: HTMLElement;
	/** Called once, when the Earth is first drawn. */
	onFirstFrame?: () => void;
	/** Called after each frame: its time, whether the Earth is in it, the quality, 1 for the globe down to 0 for the map, and the frame rate aimed at. */
	onFrame?: (time: number, earth: boolean, tier: QualityTier, globe: number, fps: number) => void;
	/** Called when the Earth textures cannot be loaded: the Earth will never be drawn. */
	onTexturesFailed?: () => void;
}

export function createGlobeApp(
	canvas: HTMLCanvasElement,
	context: WebGL2RenderingContext,
	{ render: renderParams, text, coverageLabel, cycloneLabels, mapHolder, onFirstFrame, onFrame, onTexturesFailed }: GlobeAppOptions = {},
): GlobeApp {
	const renderer = new WebGLRenderer({ canvas, context, ...CONTEXT_ATTRIBUTES });
	const scene = new Scene();
	const camera = new PerspectiveCamera(FOV, 1, 0.1, 100);
	// Below MAP.inKm the map replaces the imagery (ADR 0042). Shift+M switches back to the globe in development and previews.
	const preview = import.meta.env.DEV || BUILD.pr !== null;
	const mapParam = text && !renderParams && mapHolder
		? mapMode(new URLSearchParams(location.search).get('map'), { dev: import.meta.env.DEV, preview })
		: null;
	if (mapParam) FLIGHT.floorKm = MAP.floorKm;
	const controls = createGlobeControls(camera, canvas, RADIUS, { start: text?.view });
	let mapLayer: MapLayer | undefined;
	let mapWanted = true;
	let mapShown = false;
	let mapNear = false;
	// 1 shows the photo globe, 0 the map; eased between them.
	let photo = 1;
	let fadeTime: number | undefined;
	let disposed = false;
	let drawn = false;
	let mapRequested = false;
	const loadMap = () => {
		if (mapRequested || !mapParam || !mapHolder || !text) return;
		mapRequested = true;
		const onError = (error: unknown) => console.warn('map:', error);
		void import('./map/layer')
			.then(async ({ createMapLayer, loadMapStylesheet }) => {
				await loadMapStylesheet();
				if (!disposed) mapLayer = createMapLayer({ container: mapHolder, radius: RADIUS, grid: mapParam === 'grid', text: text.map, onError });
			})
			.catch(onError);
	};
	const toggleMap = (event: KeyboardEvent) => {
		if (mapParam && preview && event.key === 'M' && event.shiftKey) mapWanted = !mapWanted;
	};
	window.addEventListener('keydown', toggleMap);

	const hints = deviceHints(context);
	const phone = isPhone(hints);
	let tier = renderParams?.quality ?? tierFromSearch(location.search) ?? guessTier(hints);
	const preset = PRESETS[tier];
	canvas.dataset.quality = tier;
	const fps = new FpsMonitor();
	const pacer = new FramePacer();
	let focused = document.hasFocus();
	let movedAt = performance.now();
	const pace = () => {
		const next = frameRate(focused, performance.now() - movedAt);
		if (next === pacer.fps) return;
		pacer.fps = next;
		pacer.restart();
		fps.reset();
	};
	const onFocus = () => {
		focused = document.hasFocus();
		fps.reset();
		pace();
	};
	const onMove = (event: Event) => {
		if (event instanceof PointerEvent && event.type === 'pointermove' && event.buttons === 0) return;
		movedAt = performance.now();
		pace();
	};
	window.addEventListener('focus', onFocus);
	window.addEventListener('blur', onFocus);
	for (const type of MOVES) window.addEventListener(type, onMove, { passive: true, capture: true });

	const clock = new SceneClock();
	if (import.meta.env.DEV) applyDevReplay(clock, location.search);
	const earth = createEarth(renderer, RADIUS, preset.textures, onTexturesFailed);
	scene.add(earth.mesh);
	// Development and PR previews can switch to the base textures to compare.
	const compareSurface = import.meta.env.DEV || BUILD.pr !== null;
	const surfaceBytes = renderParams ? 0 : surfaceBudgetMb(tier, phone) * 1e6;
	const surface = surfaceBytes > 0
		? new SurfaceDetail({
				renderer,
				earth: earth.material,
				surfaceRoot: surfaceRoot(),
				radius: RADIUS,
				baseTexelKm: (40075 / Number.parseInt(preset.textures, 10)) / 1024,
				anisotropy: Math.min(8, renderer.capabilities.getMaxAnisotropy()),
				maxBytes: surfaceBytes,
				...(compareSurface ? surfaceFromSearch(location.search) : { mode: 'tiles', texelPixels: 2 }),
			})
		: undefined;
	const cycleSurface = (event: KeyboardEvent) => {
		if (!surface || !compareSurface || event.key !== 'S' || !event.shiftKey) return;
		surface.mode = SURFACE_MODES[(SURFACE_MODES.indexOf(surface.mode) + 1) % SURFACE_MODES.length];
		console.info('surface:', surface.mode);
	};
	window.addEventListener('keydown', cycleSurface);
	const atmosphere = createAtmosphere(RADIUS, preset.atmosphereSteps);
	earth.mesh.add(atmosphere.mesh);
	const compareClouds = import.meta.env.DEV || BUILD.pr !== null;
	const cloudMode = compareClouds ? new URLSearchParams(location.search).get('clouds') : null;
	// Relief rendered with the frames (ADR 0044), light enough for the tiers without detail tiles.
	const bakedRelief = !renderParams && !['flat', 'volume', 'columns'].includes(cloudMode ?? '');
	const cloudDetail = (preset.cloudDetail || bakedRelief) && !renderParams
		? createCloudDetail(renderer, { relief: bakedRelief, slots: preset.cloudDetail ? 48 : 24 })
		: undefined;
	const clouds = createClouds(renderer.capabilities.getMaxAnisotropy(), {
		radius: RADIUS,
		bicubic: preset.cloudBicubic,
		maxFrames: LIVE_CLOUD_FRAMES,
		detail: cloudDetail,
		bakedRelief,
	});
	if (renderParams) clouds.setVisible(true);
	// Off, the frames still give the storms of Asia (ADR 0038): their pictures wait.
	const loadClouds = async (url: string, time: number, relief: string | null, signal?: AbortSignal) =>
		clouds.visible ? loadCloudFrame(url, time, undefined, signal, relief) : emptyCloudFrame(time);
	const cloudInverse = new Matrix4();
	earth.mesh.add(clouds.mesh);
	// Frames older than the baked relief keep the volume near the ground (ADR 0028), never on phones.
	const volumeScale = renderParams || phone || cloudMode === 'flat' ? 0 : preset.cloudVolume;
	const heightDetail = volumeScale > 0 && cloudDetail
		? createCloudDetail(renderer, { levels: CLOUD_ARCHIVE_RULES.detail_height_levels, prefix: 'height', slots: 80, finerFallback: true, coarsest: true })
		: undefined;
	const volume: CloudVolume | undefined = heightDetail
		? createCloudVolume({
			opacity: clouds.opacity,
			heights: heightDetail.uniforms,
			scale: volumeScale,
			maxSamples: preset.cloudSamples,
			detail: cloudMode !== 'columns',
			levelAt: (lat, lon) => cloudDetail?.levelAt(lat, lon) ?? 0,
		})
		: undefined;
	if (volume) {
		scene.add(volume.mesh);
		Object.assign(clouds.opacity.uniforms, volume.uniforms);
		clouds.opacity.defines.VOLUME = '';
		clouds.useVolume(volume.uniforms);
		Object.assign(earth.material.uniforms, volume.uniforms);
		earth.material.defines.CLOUD_SHADOW = '';
		earth.material.needsUpdate = true;
	}
	const sunVector = new Vector3();
	const cycleClouds = (event: KeyboardEvent) => {
		if (!volume || !compareClouds || event.key !== 'C' || !event.shiftKey) return;
		volume.detail = !volume.detail;
		console.info('clouds:', volume.detail ? 'volume' : 'columns');
	};
	window.addEventListener('keydown', cycleClouds);
	const cloudFeed = new CloudFeed({
		baseUrl: liveBaseUrl(),
		tier: preset.clouds,
		relief: bakedRelief,
		load: loadClouds,
		onFrame: (frame) => {
			if (clock.mode !== 'replay' || renderParams) clouds.setFrame(frame);
			else disposeFrame(frame);
		},
		onError: (error) => console.warn('clouds:', error),
	});
	const fixtureReplay = (import.meta.env.DEV || BUILD.pr !== null) &&
		isReplayFixture(new URLSearchParams(location.search).get('storm'));
	const replayBase = fixtureReplay && !import.meta.env.DEV
		? new URL('/_replay-fixtures/', location.href).href : liveBaseUrl();
	const cloudArchive = new ArchiveCloudFeed({
		now: () => clock.wallTime(),
		baseUrl: replayBase,
		tier: preset.clouds,
		clouds,
		relief: bakedRelief,
		load: (url, time, signal, relief) => loadClouds(url, time, relief, signal),
	});
	const cloudPlayback = new CloudPlayback(clouds, cloudFeed, cloudArchive);
	const detachCloudMode = clock.on('mode', () => {
		if (!renderParams) cloudPlayback.update(clock.mode, clock.time());
	});
	const detachDevClouds = import.meta.env.DEV ? attachDevClouds(clouds, window) : undefined;
	const stars = createStarfield();
	scene.add(stars.points);

	const coverage = createCoverage({ baseUrl: liveBaseUrl(), onError: (error) => console.warn('coverage:', error) });
	earth.setCoverage(coverage.texture);
	const detachCoverageLabel = coverageLabel
		? attachCoverageLabel({
				canvas,
				label: coverageLabel,
				camera,
				radius: RADIUS,
				at: (lat, lon) => (!coverage.at(lat, lon) ? null : coldTops.mesh.visible && stormViewAt(lat, lon) ? 'storms' : 'gap'),
			})
		: undefined;

	const late = new LateFlashes(LIVE_DELAYS, clock.wallTime());
	const feedOptions: Partial<LiveClientOptions> = {
		now: () => clock.wallTime(),
		onManifest: () => coverage.retry(),
		onChunk: (chunk, ref) => late.add(chunk, Date.parse(ref.start), clock.wallTime()),
	};
	const live = startLiveFeed(feedOptions);
	const flashDays = new FlashDays({ baseUrl: liveBaseUrl(), now: () => clock.wallTime() });
	const data = new SceneData(clock, live, (ring) => {
		late.since = clock.wallTime();
		return startLiveFeed({ ...feedOptions, ring });
	}, renderParams ? undefined : flashDays);
	const replay = new StormReplay(data, clock, controls, replayBase, () => ({ fov: camera.fov, aspect: camera.aspect }));
	const track = new StormTrack(RADIUS);
	scene.add(track.group);
	const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
	const activeFeed = renderParams ? null : new ActiveFeed({
		baseUrl: liveBaseUrl(),
		now: () => clock.wallTime(),
		onError: (error) => console.warn('active storms:', error),
	});
	const playbackDelays = () => (clock.mode === 'live' ? LIVE_DELAYS : NO_DELAY);
	const focus = new StormFocus({
		clock,
		replay,
		feed: activeFeed,
		controls,
		track,
		view: () => ({ fov: camera.fov, aspect: camera.aspect }),
		observedTime: (sources) => observedTime(clock.time(), playbackDelays(), sources),
		reducedMotion: () => reducedMotion.matches,
	});
	scene.add(focus.footprint.group);
	const lightning = createLightning(live.ring, {
		radius: RADIUS,
		capacity: preset.maxFlashes ?? live.ring.capacity,
		lightMapWidth: preset.lightMapWidth,
		clouds: clouds.opacity,
		phone,
	});
	scene.add(lightning.mesh);
	clouds.setFlashLight(lightning.light);
	const coldTops = createColdTops({ radius: RADIUS, onError: (error) => console.warn('cold tops:', error) });
	scene.add(coldTops.mesh);
	const cyclones = renderParams || !text ? undefined : createCyclones({
		radius: RADIUS,
		baseUrl: liveBaseUrl(),
		text,
		labels: cycloneLabels,
		onError: (error) => console.warn('cyclones:', error),
	});
	if (cyclones) scene.add(cyclones.group);
	const wind = createWindLayer({ radius: RADIUS, cloudOpacity: clouds.opacity, bakeScale: () => PRESETS[tier].windBake });
	scene.add(wind.object);
	const windFeed = new WindFeed({ baseUrl: liveBaseUrl(), layer: wind, storage: WIND_ENABLED ? undefined : null, now: () => clock.wallTime(), onError: (error) => console.warn('wind:', error) });
	const sound = createSound(live.ring, camera, RADIUS);
	let post: PostProcessing | undefined = preset.postProcessing
		? createPostProcessing(renderer, scene, camera, [lightning.mesh])
		: undefined;
	let dprQuery: MediaQueryList | undefined;

	/** Applies what can change at runtime; textures and flash capacity stay as loaded. */
	const downgrade = () => {
		const next = lowerTier(tier);
		if (next === tier) return;
		tier = next;
		canvas.dataset.quality = tier;
		if (!PRESETS[tier].cloudLight) clouds.setFlashLight(null);
		if (surface) surface.tiles.maxBytes = surfaceBudgetMb(tier, phone) * 1e6;
		atmosphere.setSteps(PRESETS[tier].atmosphereSteps);
		if (PRESETS[tier].cloudVolume > 0) volume?.setQuality({ scale: PRESETS[tier].cloudVolume, maxSamples: PRESETS[tier].cloudSamples });
		if (!PRESETS[tier].postProcessing) {
			post?.dispose();
			post = undefined;
		}
		resize();
	};

	const resize = () => {
		const width = renderParams?.width ?? window.innerWidth;
		const height = renderParams?.height ?? window.innerHeight;
		renderer.setPixelRatio(
			renderParams ? 1 : budgetPixelRatio(window.devicePixelRatio, PRESETS[tier].maxPixelRatio, width, height, PRESETS[tier].maxMegapixels),
		);
		renderer.setSize(width, height, false);
		post?.setSize(width, height, renderer.getPixelRatio());
		camera.aspect = width / height;
		camera.updateProjectionMatrix();
		controls.resize();
	};

	const watchPixelRatio = () => {
		dprQuery?.removeEventListener('change', onPixelRatioChange);
		dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
		dprQuery.addEventListener('change', onPixelRatioChange);
	};

	function onPixelRatioChange() {
		resize();
		watchPixelRatio();
	}

	resize();
	watchPixelRatio();
	window.addEventListener('resize', resize);

	const viewport = new Vector2();
	const fitClipPlanes = () => {
		const { near, far } = clipPlanes(camera.position.length(), RADIUS, SHELLS);
		if (near === camera.near && far === camera.far) return;
		camera.near = near;
		camera.far = far;
		camera.updateProjectionMatrix();
	};

	let closeUp = false;
	const draw = (time: number) => {
		if (!renderParams) replay.update();
		const stormView = (clock.mode === 'replay' && Boolean(replay.state.selected || replay.state.loading)) || focus.selected;
		if (!renderParams) {
			controls.holdRotation(stormView || Boolean(replay.state.loading));
			controls.update(time);
		}
		renderer.getSize(focus.footprint.viewport);
		focus.update(performance.now());
		fitClipPlanes();
		const altitudeKm = worldToKm(camera.position.length() - RADIUS, RADIUS);
		if (altitudeKm < MAP.loadKm) loadMap();
		const wanted = mapWanted && inMapRange(altitudeKm, mapShown);
		mapNear = wanted;
		const synced = (wanted || photo < 1) && Boolean(mapLayer?.sync(camera, canvas.clientHeight || window.innerHeight));
		mapShown = wanted && synced;
		const step = fadeTime === undefined || reducedMotion.matches ? 1 : (time - fadeTime) / MAP.fadeMs;
		fadeTime = time;
		photo = synced ? Math.min(1, Math.max(0, photo + (mapShown ? -step : step))) : 1;
		if (mapLayer && photo >= 1) mapLayer.map.getContainer().hidden = true;
		if (mapParam) {
			// The earth writes photo as its alpha: the browser lays the canvas over the map, no CSS blend or opacity.
			earth.material.uniforms.photoShown.value = photo;
			atmosphere.setShown(photo);
			clouds.setFlatShown(photo);
			if (post) post.keepAlpha = photo < 1;
			// Opaque behind the globe too: macOS drops the haze of the limb and the stars where the canvas has no alpha.
			renderer.setClearAlpha(photo < 1 ? 0 : 1);
		}
		if (clock.playing && clock.atPresent()) void replay.live();
		const now = clock.time();
		earth.setTime(now);
		camera.updateMatrixWorld();
		surface?.update(camera, renderParams?.height ?? window.innerHeight);
		atmosphere.setTime(now);
		// Live clouds would load only to be dropped while a storm opens.
		if (!renderParams && !(clock.mode === 'live' && replay.state.loading)) cloudPlayback.update(clock.mode, now);
		clouds.setTime(now);
		const marched = clouds.unlit;
		if (cloudDetail) {
			camera.updateMatrixWorld();
			cloudDetail.update({
				camera,
				inverseWorld: cloudInverse.copy(clouds.mesh.matrixWorld).invert(),
				shellRadius: cloudShellRadius(RADIUS),
				kmPerUnit: EARTH_RADIUS_KM / RADIUS,
				heightPx: canvas.clientHeight || window.innerHeight,
				frames: clouds.detailFrames(),
				now: performance.now(),
			});
			if (marched) heightDetail?.update({
				camera,
				inverseWorld: cloudInverse,
				shellRadius: cloudShellRadius(RADIUS),
				kmPerUnit: EARTH_RADIUS_KM / RADIUS,
				heightPx: canvas.clientHeight || window.innerHeight,
				frames: clouds.heightFrames(),
				now: performance.now(),
			});
		}
		stars.setTime(now);
		coldTops.update({
			frames: clouds.coldTopFrames(),
			wallMs: renderParams ? now : performance.now(),
			sun: sunDirection(new Date(now)),
			steady: Boolean(renderParams) || reducedMotion.matches,
		});
		if (photo < 0.5) coldTops.mesh.visible = false;
		earth.setStormView(coldTops.mesh.visible ? 1 : 0);
		cyclones?.update({
			time: clouds.mesh.visible ? cloudTime(now, clouds.frameTimes) : now,
			wallMs: performance.now(),
			camera,
			heightPx: canvas.clientHeight || window.innerHeight,
			sun: sunDirection(new Date(now)),
			steady: reducedMotion.matches,
			ready: clouds.frameTimes.length > 0,
		});
		data.update(now);
		const delays = playbackDelays();
		// Sizes, channels and bloom follow the camera height only, so a view never pumps with its own flashes.
		const kmPerPx = (2 * worldToKm(camera.position.length() - RADIUS, RADIUS) * Math.tan((camera.fov * Math.PI) / 360)) / renderer.getSize(viewport).y;
		const wallMs = renderParams ? now : performance.now();
		windFeed.setTime(now, wallMs);
		wind.update({ renderer, kmPerPx, wallMs, sun: sunDirection(new Date(now)), steady: reducedMotion.matches, stormView });
		lightning.stormView = stormView;
		closeUp = inMapRange(altitudeKm, closeUp);
		lightning.closeUp = closeUp;
		lightning.freeReplay = clock.mode === 'replay' && !stormView;
		if (!renderParams) {
			const { lat, lon } = controls.view();
			const reachKm = groundReachKm(camera, RADIUS, lat, lon);
			lightning.view = { lat, lon, reachKm, radiusKm: Math.min(reachKm, (kmPerPx * viewport.length()) / 2) };
		}
		lightning.viewKmPerPx = kmPerPx;
		lightning.veilShown = VEIL.crisp + (1 - VEIL.crisp) * photo;
		lightning.mapShown = 1 - photo;
		lightning.setTime(now, delays, clock.mode === 'replay' ? clock.speed : 1);
		sound.update(now, delays, lightning.heroShare);
		if (!renderParams && focused && fps.frame(time, pacer.fps)) downgrade();
		lightning.cloudLit = photo >= 0.5 && clouds.mesh.visible && PRESETS[tier].cloudLight;
		if (lightning.cloudLit) lightning.renderLightMap(renderer, camera);
		if (volume && marched && photo >= 0.5 && PRESETS[tier].cloudVolume > 0) {
			volume.render(renderer, {
				camera,
				earth: earth.mesh,
				now,
				sun: sunVector.set(...sunDirection(new Date(now))),
				width: canvas.clientWidth || window.innerWidth,
				height: canvas.clientHeight || window.innerHeight,
				light: PRESETS[tier].cloudLight ? lightning.light : null,
			});
			// The flat layer steps aside pixel by pixel, where the volume knows the heights.
			clouds.setFlatShown(photo);
		} else if (volume) {
			volume.hide();
			clouds.setFlatShown(photo);
		}
		if (post) {
			post.setBloom(bloomStrength(kmPerPx, BLOOM.strength), bloomRadius(kmPerPx, BLOOM.nearRadius, BLOOM.radius));
			post.render();
		} else renderer.render(scene, camera);
		if (!drawn && earth.mesh.visible) {
			drawn = true;
			onFirstFrame?.();
		}
		if (!drawn) movedAt = performance.now();
		onFrame?.(time, earth.mesh.visible, tier, photo, pacer.fps);
	};
	if (!renderParams) {
		movedAt = performance.now();
		renderer.setAnimationLoop((time) => {
			if (controls.flying()) movedAt = performance.now();
			pace();
			if (pacer.due(time)) draw(time);
		});
	}
	const render = renderParams
		? createRenderHandle(renderParams, {
				clock,
				camera,
				radius: RADIUS,
				feed: live,
				clouds: cloudFeed,
				loaded: () => earth.mesh.visible && coverage.settled,
				draw: () => draw(0),
			})
		: undefined;

	const detachPicking = renderParams ? undefined : attachStormPicking(canvas, camera, focus, () => clock.mode === 'live');

	if (preview) void runDevFlights(controls.flyTo, location.search);
	const reload = (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'reload';
	const initialFrame: unknown = reload ? history.state?.scintilleReplayFrame : undefined;
	const navigation = renderParams ? undefined : new ReplayNavigation(replay, clock, controls, {
		url: () => new URL(location.href),
		initialView: (slug) => readFrameCheckpoint(initialFrame, slug, camera.fov, camera.aspect),
		archived: (time) => flashDays.reaches(time),
		write: (url, push) => { if (push) history.pushState(null, '', url); else history.replaceState(history.state, '', url); },
		onPop: (listener) => { window.addEventListener('popstate', listener); return () => window.removeEventListener('popstate', listener); },
	});
	const rememberFrame = () => {
		const detail = replay.state.selected;
		let checkpoint: FrameCheckpoint | null = null;
		if (clock.mode === 'replay' && detail && !replay.state.loading && controls.isAt(frameStorm(detail.bounds, camera.fov, camera.aspect))) {
			checkpoint = { slug: detail.storm.slug, fov: camera.fov, aspect: camera.aspect, view: controls.view() };
		}
		history.replaceState({ ...history.state, scintilleReplayFrame: checkpoint }, '', location.href);
	};
	if (navigation) window.addEventListener('pagehide', rememberFrame, { capture: true });
	if (!(import.meta.env.DEV && new URLSearchParams(location.search).has('replay'))) void navigation?.restore();

	return {
		flyTo: controls.flyTo,
		view: controls.view,
		probe: () => ({ ...controls.view(), flying: controls.flying(), inMapRange: mapNear }),
		clock,
		cyclones,
		data,
		replay,
		focus,
		shareUrl: () => navigation?.shareUrl() ?? location.href,
		clouds,
		cloudFeed,
		cloudStatus: () => cloudPlayback.status,
		wind: windFeed,
		windShown: () => windFeed.shown && wind.object.visible,
		sound,
		lightning,
		feedStatus: () =>
			feedStatus(data.liveClient.manifest, data.liveClient.loadedAt, clock.wallTime(), data.liveClient.failures > 0),
		glare: () => {
			const eye = camera.position.toArray();
			const ground = HUD_ANCHORS.map(([x, y]) => groundAlong(eye, hudRay.set(x, y, 0.5).unproject(camera).sub(camera.position).toArray(), RADIUS));
			return glare(eye, sunDirection(new Date(clock.time())), worldToKm(camera.position.length() - RADIUS, RADIUS), ground);
		},
		observedTime: () => observedTime(clock.time(), playbackDelays(), focus.subject?.sources),
		hasData: (time) => data.covers(time),
		dataStart: () => data.coverageStart(),
		archiveStart: () => flashDays.index()?.firstDay ?? null,
		debug: {
			ring: live.ring,
			get client() { return data.liveClient; },
			delays: playbackDelays,
			late,
			quality: () => tier,
		},
		render,
		surface,
		map: mapParam ? {
			mismatch: () => mapLayer?.mismatch(camera, RADIUS) ?? null,
			shown: () => mapShown,
			loaded: () => Boolean(mapLayer?.map.loaded() && mapLayer.map.areTilesLoaded()),
			view: controls.view,
			place: controls.place,
		} : undefined,
		cloudVolume: volume && compareClouds
			? {
					get detail() { return volume.detail; },
					set detail(on: boolean) { volume.detail = on; },
					coverage: () => volume.coverage(renderer),
					styleCheck: () => volume.styleCheck(renderer),
				}
			: undefined,
		dispose() {
			disposed = true;
			FLIGHT.floorKm = CAMERA_FLOOR_KM;
			mapLayer?.dispose();
			window.removeEventListener('keydown', toggleMap);
			window.removeEventListener('keydown', cycleSurface);
			window.removeEventListener('keydown', cycleClouds);
			window.removeEventListener('focus', onFocus);
			window.removeEventListener('blur', onFocus);
			for (const type of MOVES) window.removeEventListener(type, onMove, { capture: true });
			volume?.dispose();
			heightDetail?.dispose();
			surface?.dispose();
			renderer.setAnimationLoop(null);
			window.removeEventListener('pagehide', rememberFrame, { capture: true });
			controls.dispose();
			navigation?.dispose();
			detachPicking?.();
			focus.dispose();
			replay.dispose();
			track.dispose();
			data.dispose();
			detachCloudMode();
			cloudPlayback.dispose();
			detachCoverageLabel?.();
			coverage.dispose();
			window.removeEventListener('resize', resize);
			dprQuery?.removeEventListener('change', onPixelRatioChange);
			earth.dispose();
			atmosphere.dispose();
			coldTops.dispose();
			cyclones?.dispose();
			windFeed.dispose();
			wind.dispose();
			detachDevClouds?.();
			clouds.dispose();
			cloudDetail?.dispose();
			stars.dispose();
			post?.dispose();
			lightning.dispose();
			sound.dispose();
			renderer.dispose();
		},
	};
}

const TAP_SLOP_PX = 8;
const TAP_MS = 600;
/** Pick radius around a tap or the mouse, CSS px. */
const PICK_PX = { mouse: 12, touch: 24 };

/** Tap or click on a live storm to select it; the mouse cursor shows which ones can be picked. */
function attachStormPicking(canvas: HTMLCanvasElement, camera: PerspectiveCamera, focus: StormFocus, live: () => boolean): () => void {
	let down: { id: number; x: number; y: number; t: number; multi: boolean } | undefined;
	let pointers = 0;
	let hover: { x: number; y: number } | undefined;
	let frame = 0;
	const at = (x: number, y: number, px: number) => {
		if (!live() || focus.cells().length === 0) return null;
		const rect = canvas.getBoundingClientRect();
		const ndc = new Vector2(((x - rect.left) / rect.width) * 2 - 1, -((y - rect.top) / rect.height) * 2 + 1);
		const point = surfacePoint(ndc, camera, RADIUS);
		if (!point) return null;
		const distance = camera.position.distanceTo(new Vector3(...latLonToVector(point.lat, point.lon)).multiplyScalar(RADIUS));
		const kmPerPx = (worldToKm(distance, RADIUS) * 2 * Math.tan((camera.fov * Math.PI) / 360)) / (rect.height || 1);
		return { ...point, radiusKm: Math.max(px * kmPerPx, 8) };
	};
	const onDown = (event: PointerEvent) => {
		pointers++;
		if (pointers === 1) down = { id: event.pointerId, x: event.clientX, y: event.clientY, t: performance.now(), multi: false };
		else if (down) down.multi = true;
	};
	const onUp = (event: PointerEvent) => {
		pointers = Math.max(0, pointers - 1);
		const start = down;
		if (pointers === 0) down = undefined;
		if (!start || start.multi || start.id !== event.pointerId || event.type === 'pointercancel') return;
		if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > TAP_SLOP_PX || performance.now() - start.t > TAP_MS) return;
		const hit = at(event.clientX, event.clientY, event.pointerType === 'touch' ? PICK_PX.touch : PICK_PX.mouse);
		if (hit) asked.liveStorm(focus.pick(hit.lat, hit.lon, hit.radiusKm));
	};
	const onMove = (event: PointerEvent) => {
		if (event.pointerType !== 'mouse' || event.buttons !== 0) return;
		hover = { x: event.clientX, y: event.clientY };
		if (frame) return;
		frame = requestAnimationFrame(() => {
			frame = 0;
			const hit = hover && at(hover.x, hover.y, PICK_PX.mouse);
			const over = Boolean(hit && pickCell(focus.cells(), hit.lat, hit.lon, hit.radiusKm));
			canvas.style.cursor = over ? 'pointer' : '';
		});
	};
	canvas.addEventListener('pointerdown', onDown);
	canvas.addEventListener('pointerup', onUp);
	canvas.addEventListener('pointercancel', onUp);
	canvas.addEventListener('pointermove', onMove);
	return () => {
		cancelAnimationFrame(frame);
		canvas.style.cursor = '';
		canvas.removeEventListener('pointerdown', onDown);
		canvas.removeEventListener('pointerup', onUp);
		canvas.removeEventListener('pointercancel', onUp);
		canvas.removeEventListener('pointermove', onMove);
	};
}
