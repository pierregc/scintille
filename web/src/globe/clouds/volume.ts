import {
	BufferGeometry,
	type Camera,
	DataUtils,
	Float32BufferAttribute,
	HalfFloatType,
	type IUniform,
	LinearFilter,
	Matrix4,
	Mesh,
	type Object3D,
	OrthographicCamera,
	Scene,
	ShaderMaterial,
	type Texture,
	UnsignedByteType,
	Vector2,
	Vector3,
	Vector4,
	WebGLArrayRenderTarget,
	type WebGLRenderer,
	WebGLRenderTarget,
} from 'three';
import { type StyleBounds, styleBounds, VEIL_MAX_OPACITY, VOLUME_KNEE, VOLUME_MAX_OPACITY } from './bounds';
import {
	reliefFragmentShader,
	passVertexShader,
	rawFieldFragmentShader,
	spreadFragmentShader,
	styleFragmentShader,
	sunFragmentShader,
} from './volume.glsl';
import { lookedAt } from '../surface';

export { volumeFieldGlsl } from './field.glsl';

const EARTH_RADIUS_KM = 6371;
const DEG = Math.PI / 180;
const KM_PER_DEGREE = (EARTH_RADIUS_KM * Math.PI) / 180;

/**
 * Texel sizes (km) of the nested windows: the two finest around the ground below the screen centre,
 * the others around the centre.
 */
export const WINDOW_TEXEL_KM = [1, 2, 4, 8, 16, 32] as const;
/** Windows fine enough to give the ground its shadows. */
const SHADOW_WINDOWS = 4;
/** Windows around the ground below the screen centre. */
const NEAR_WINDOWS = 2;
/** Screen height (NDC) the two finest windows centre on, where oblique views magnify the ground. */
const NEAR_SCREEN_Y = -0.4;
/** Farthest (km) the two finest windows' centre may sit from the others', so the 2 km window stays inside the 4 km one. */
export const NEAR_MAX_KM = 400;
/** Camera heights (km) over which the clouds' shadows on the ground fade out. */
export const SHADOW_FADE_KM = [1800, 2800] as const;
/**
 * Relief light (ADR 0034): the broad slopes of the dense tops are drawn RELIEF_EXAGGERATION ×
 * texelKm^RELIEF_SCALE times steeper (3 in the 1 km window, 7 in the 32 km one), the same rule at
 * every height; slopes under RELIEF_CORE, compression noise rather than shape, are cored out.
 */
const RELIEF_EXAGGERATION = 3;
const RELIEF_SCALE = 0.25;
const RELIEF_CORE = 0.035;
/** Sine of the highest sun the relief light takes (45°), so a noon sun still shows the shape. */
const RELIEF_SUN_CAP = 0.71;
/** Widths (texels) of the broad shape and of its wider surroundings. */
const RELIEF_WIDTH_TEXELS = [1.5, 4] as const;
/** Share of the relief light's shading kept on screen. */
const RELIEF_STRENGTH = 0.7;
/** Direct light left on a top in the shadow of a taller cloud. */
const RELIEF_SKY = 0.15;
/** Km per CSS pixel at the screen centre over which the relief fades out, as the 32 km window's texels shrink under 3.4 pixels. */
export const RELIEF_TOP_PX_KM = [19, 28] as const;
/** Cover of the 1 and 2 km windows sharpened against its ring of neighbours (ADR 0034): crisper small clouds, the same mean. */
const COVER_SHARPEN = 1;
/** A window moves only once the view has moved this many of its texels. */
const SNAP_TEXELS = 32;

export interface Window {
	/** Centre latitude and longitude, radians. */
	lat: number;
	lon: number;
	/** Half spans, radians. */
	halfLat: number;
	halfLon: number;
}

/**
 * Window `k` of `texels` square around a point (degrees), its centre snapped to its own texel grid
 * so a moving view does not resample the clouds.
 */
export function windowAround(latDeg: number, lonDeg: number, k: number, texels: number): Window {
	const stepLat = WINDOW_TEXEL_KM[k] / KM_PER_DEGREE;
	const coarse = WINDOW_TEXEL_KM[SHADOW_WINDOWS - 1] / KM_PER_DEGREE;
	const snappedLat = Math.round(latDeg / coarse) * coarse;
	const cos = Math.max(Math.round(Math.cos(Math.min(Math.abs(snappedLat), 72.7) * DEG) * 20) / 20, 0.3);
	const stepLon = stepLat / cos;
	const lat = Math.round(latDeg / stepLat) * stepLat;
	const lon = Math.round(lonDeg / stepLon) * stepLon;
	return { lat: lat * DEG, lon: lon * DEG, halfLat: ((texels * stepLat) / 2) * DEG, halfLon: ((texels * stepLon) / 2) * DEG };
}

/** `to` (degrees), moved along the great circle toward `from` until it is at most `maxKm` away. */
export function within(from: [number, number], to: [number, number], maxKm: number): [number, number] {
	const unit = ([lat, lon]: [number, number]) => [Math.cos(lat * DEG) * Math.cos(lon * DEG), Math.sin(lat * DEG), -Math.cos(lat * DEG) * Math.sin(lon * DEG)];
	const a = unit(from);
	const b = unit(to);
	const angle = Math.acos(Math.min(1, Math.max(-1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])));
	const most = maxKm / EARTH_RADIUS_KM;
	if (angle <= most) return to;
	const sin = Math.sin(angle);
	const wa = Math.sin(angle - most) / sin;
	const wb = Math.sin(most) / sin;
	const p = a.map((v, i) => v * wa + b[i] * wb);
	return [Math.asin(Math.min(1, Math.max(-1, p[1]))) / DEG, Math.atan2(-p[2], p[0]) / DEG];
}

/** Great-circle distance (km) between two points (degrees). */
export function kmBetween([lat1, lon1]: [number, number], [lat2, lon2]: [number, number]): number {
	const a = Math.sin(((lat2 - lat1) * DEG) / 2) ** 2 + Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(((lon2 - lon1) * DEG) / 2) ** 2;
	return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** How much of the clouds' shadows the ground shows at a camera height (km). */
export function shadowFade(heightKm: number): number {
	const [a, b] = SHADOW_FADE_KM;
	const t = Math.min(1, Math.max(0, (heightKm - a) / (b - a)));
	return 1 - t * t * (3 - 2 * t);
}

/** How much of the relief light and the shadows of taller clouds show at a footprint at the screen centre (km per CSS pixel). */
export function reliefFade(centrePxKm: number): number {
	const [a, b] = RELIEF_TOP_PX_KM;
	const t = Math.min(1, Math.max(0, (centrePxKm - a) / (b - a)));
	return 1 - t * t * (3 - 2 * t);
}

/** Finest window the relief light reads where a CSS pixel covers `pxKm` km: the one whose texel spans about 3.4 pixels. */
export function finestReliefWindow(pxKm: number): number {
	return Math.min(4, Math.max(0, Math.floor(Math.log2(3.4 * pxKm))));
}

/**
 * Window to bake this frame among `from` and up: a missing one first, coarsest first; else, every
 * `every` frames, the next stale one in turn, so no window starves the others; else one in turn every
 * `refresh` frames, in case something unseen moved. -1 for none.
 */
export function windowToBake(missing: readonly boolean[], stale: () => readonly boolean[], from: number, frame: number, every: number, refresh: number): number {
	const count = missing.length - from;
	for (let k = missing.length - 1; k >= from; k--) if (missing[k]) return k;
	if (count <= 0 || frame % every !== 0) return -1;
	const changed = stale();
	const start = Math.floor(frame / every) % count;
	for (let i = 0; i < count; i++) {
		const k = from + ((start + i) % count);
		if (changed[k]) return k;
	}
	return frame % refresh === 0 ? from + (Math.floor(frame / refresh) % count) : -1;
}

/** Taps per side over each texel of window `k` for the heights and the cover, so coarse windows hold texel means. */
export function bakeTaps(k: number): [number, number] {
	return [[1, 1], [1, 1], [2, 1], [2, 2], [4, 2], [8, 4]][k] as [number, number];
}

export interface CloudVolumeOptions {
	/** Uniforms and defines of the cloud layer's opacity (frames, blend, detail). */
	opacity: { uniforms: Record<string, IUniform>; defines: Record<string, string> };
	/** Uniforms of the cloud-top height tiles (prefix `height`). */
	heights?: Record<string, IUniform>;
	/** Texels per window side. */
	texels?: number;
	/** Styled detail (ADR 0030); off gives the observed columns only. */
	detail?: boolean;
}

export interface VolumeView {
	camera: Camera;
	/** The Earth mesh, whose frame the clouds live in. */
	earth: Object3D;
	/** Sun direction in the Earth's frame. */
	sun: Vector3;
	/** CSS height of the view. */
	height: number;
}

/** The clouds' columns around the view (ADR 0043): their relief light for the cloud layer and their shadows for the ground. */
export interface CloudVolume {
	/** What other materials need to read the field: share these uniforms and include `volumeFieldGlsl`. */
	readonly uniforms: Record<string, IUniform>;
	detail: boolean;
	/** Bakes at most one window for this frame; call before rendering the scene. */
	render(renderer: WebGLRenderer, view: VolumeView): void;
	/** Turns the relief light and the shadows off, for a quality tier without them. */
	hide(): void;
	/** How far the styling strays from the observations over window `k` (the 1 km one by default), for development checks. */
	styleCheck(renderer: WebGLRenderer, k?: number): StyleBounds;
	dispose(): void;
}

const fullScreen = () => {
	const geometry = new BufferGeometry();
	geometry.setAttribute('position', new Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
	return geometry;
};

export function createCloudVolume({ opacity, heights = {}, texels = 512, detail = true }: CloudVolumeOptions): CloudVolume {
	// Field and observations in half floats: 8 bits would step the tops by 78 m, which the light turns into contour lines.
	const field = new WebGLArrayRenderTarget(texels, texels, WINDOW_TEXEL_KM.length, { depthBuffer: false, type: HalfFloatType });
	const sun = new WebGLArrayRenderTarget(texels, texels, WINDOW_TEXEL_KM.length, { depthBuffer: false, type: UnsignedByteType });
	const raw = new WebGLRenderTarget(texels, texels, { depthBuffer: false, type: HalfFloatType });
	// The relief light of every window and the sunlit share of its tops, and their spread tops on the way.
	const reliefLight = new WebGLArrayRenderTarget(texels, texels, WINDOW_TEXEL_KM.length, { depthBuffer: false, type: HalfFloatType });
	const spread = new WebGLRenderTarget(texels, texels, { depthBuffer: false, type: HalfFloatType });
	for (const target of [field, sun, raw, reliefLight, spread]) {
		target.texture.minFilter = LinearFilter;
		target.texture.magFilter = LinearFilter;
		target.texture.generateMipmaps = false;
	}

	const windows = WINDOW_TEXEL_KM.map(() => new Vector4(0, 0, 1e-6, 1e-6));
	const uniforms: Record<string, IUniform> = {
		volumeField: { value: field.texture },
		volumeSun: { value: sun.texture },
		volumeWindows: { value: windows },
		shadowOn: { value: 0 },
		volumeRelief: { value: reliefLight.texture },
		reliefOn: { value: 0 },
		reliefKmPerUnit: { value: 0 },
		reliefSky: { value: RELIEF_SKY },
		volumeMaxOpacity: { value: VOLUME_MAX_OPACITY },
		volumeKnee: { value: VOLUME_KNEE },
		volumeVeilOpacity: { value: VEIL_MAX_OPACITY },
	};
	const bakeWindow = { value: new Vector4() };
	const bakeTexels = { value: texels };
	const sunDir = { value: new Vector3(1, 0, 0) };

	const pass = (fragmentShader: string, passUniforms: Record<string, IUniform>, defines: Record<string, string> = {}) =>
		new ShaderMaterial({ vertexShader: passVertexShader, fragmentShader, uniforms: passUniforms, defines, depthTest: false, depthWrite: false });
	const taps = { value: new Vector2(1, 1) };
	const rawMaterial = pass(
		rawFieldFragmentShader,
		{ ...opacity.uniforms, ...heights, bakeWindow, bakeTexels, bakeTaps: taps },
		{ ...opacity.defines, ...(Object.keys(heights).length > 0 ? { HEIGHTS: '' } : {}) },
	);
	const styleUniforms: Record<string, IUniform> = {
		rawField: { value: raw.texture },
		bakeWindow,
		bakeTexels,
		texelKm: { value: 1 },
		styled: { value: detail ? 1 : 0 },
		coverSharpen: { value: detail ? COVER_SHARPEN : 0 },
		sunDir,
	};
	const styleMaterial = pass(styleFragmentShader, styleUniforms);
	const groundOn = { value: 1 };
	const sunMaterial = pass(sunFragmentShader, { ...uniforms, bakeWindow, sunDir, lightGain: { value: 2.5 }, groundOn });
	const spreadUniforms: Record<string, IUniform> = {
		volumeField: { value: field.texture },
		spreadSource: { value: raw.texture },
		spreadLayer: { value: 0 },
		spreadStep: { value: new Vector2() },
		spreadWidth: { value: new Vector2(1, 1) },
	};
	const spreadMaterial = pass(spreadFragmentShader, spreadUniforms);
	const reliefExaggeration = { value: detail ? RELIEF_EXAGGERATION : 0 };
	const bakeLayer = { value: 0 };
	const reliefMaterial = pass(reliefFragmentShader, {
		spread: { value: spread.texture },
		volumeField: { value: field.texture },
		volumeSun: { value: sun.texture },
		bakeLayer,
		bakeWindow,
		bakeTexels,
		texelKm: styleUniforms.texelKm,
		sunDir,
		reliefStrength: { value: RELIEF_STRENGTH },
		reliefExaggeration,
		reliefScalePow: { value: RELIEF_SCALE },
		reliefCore: { value: RELIEF_CORE },
		reliefSunCap: { value: RELIEF_SUN_CAP },
	});
	const passScene = new Scene();
	const passCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
	const quad = new Mesh(fullScreen(), rawMaterial);
	quad.frustumCulled = false;
	passScene.add(quad);

	let frame = 0;
	const earthInverse = new Matrix4();
	const eye = new Vector3();
	const look = new Vector3();
	const dir = new Vector3();

	const draw = (renderer: WebGLRenderer, material: ShaderMaterial, target: WebGLRenderTarget | WebGLArrayRenderTarget | null, layer = 0) => {
		quad.material = material;
		renderer.setRenderTarget(target, layer);
		renderer.render(passScene, passCamera);
	};

	// What a window's bake depends on: its place, the frames and their blend, the tiles loaded, the sun,
	// and whether the ground takes its shadows. Without them, coarser steps of blend and sun: far
	// shading changes little between them.
	const versionOf = (uniform: IUniform | undefined) => {
		const texture = uniform?.value as Texture | null | undefined;
		return texture ? `${texture.uuid}.${texture.version}` : '-';
	};
	const inputs = (shadows: boolean) => [
		versionOf(opacity.uniforms.cloudMap),
		versionOf(opacity.uniforms.cloudMapNext),
		Math.round((opacity.uniforms.cloudMix?.value ?? 0) * (shadows ? 64 : 8)),
		versionOf(opacity.uniforms.detailPagesA),
		versionOf(opacity.uniforms.detailPagesB),
		versionOf(heights.heightPagesA),
		versionOf(heights.heightPagesB),
		sunDir.value.toArray().map((v) => Math.round(v * (shadows ? 1000 : 100))).join(','),
		styleUniforms.styled.value,
		shadows,
	].join('|');
	const signatures: string[] = WINDOW_TEXEL_KM.map(() => '');
	const signature = (k: number, latDeg: number, lonDeg: number, shared: string) => {
		const w = windowAround(latDeg, lonDeg, k, texels);
		return `${w.lat.toFixed(6)},${w.lon.toFixed(6)}|${shared}`;
	};

	// Where each window was last baked: it stays until the view has moved far enough.
	const placed: ([number, number] | null)[] = WINDOW_TEXEL_KM.map(() => null);
	const empty = (k: number) => {
		windows[k].set(0, 0, 1e-6, 1e-6);
		signatures[k] = '';
		placed[k] = null;
	};

	// Observations, then their styling, then the sunlight through the styled columns, then the light
	// of the broad shape.
	const bake = (renderer: WebGLRenderer, k: number, latDeg: number, lonDeg: number, shadows: boolean) => {
		signatures[k] = signature(k, latDeg, lonDeg, inputs(shadows));
		placed[k] = [latDeg, lonDeg];
		const w = windowAround(latDeg, lonDeg, k, texels);
		windows[k].set(w.lat, w.lon, w.halfLat, w.halfLon);
		bakeWindow.value.copy(windows[k]);
		styleUniforms.texelKm.value = WINDOW_TEXEL_KM[k];
		taps.value.set(...bakeTaps(k));
		groundOn.value = shadows && k < SHADOW_WINDOWS ? 1 : 0;
		draw(renderer, rawMaterial, raw);
		draw(renderer, styleMaterial, field, k);
		draw(renderer, sunMaterial, sun, k);
		// Dense tops spread across, then along (through the free observations target), then lit.
		spreadUniforms.spreadWidth.value.set(...RELIEF_WIDTH_TEXELS);
		spreadUniforms.spreadLayer.value = k;
		spreadUniforms.spreadSource.value = spread.texture;
		spreadUniforms.spreadStep.value.set(1 / texels, 0);
		draw(renderer, spreadMaterial, raw);
		spreadUniforms.spreadLayer.value = -1;
		spreadUniforms.spreadSource.value = raw.texture;
		spreadUniforms.spreadStep.value.set(0, 1 / texels);
		draw(renderer, spreadMaterial, spread);
		bakeLayer.value = k;
		draw(renderer, reliefMaterial, reliefLight, k);
	};

	const volume: CloudVolume = {
		uniforms,
		get detail() { return styleUniforms.styled.value > 0.5; },
		set detail(on: boolean) {
			styleUniforms.styled.value = on ? 1 : 0;
			reliefExaggeration.value = on ? RELIEF_EXAGGERATION : 0;
			styleUniforms.coverSharpen.value = on ? COVER_SHARPEN : 0;
		},
		render(renderer, view) {
			const camera = view.camera;
			earthInverse.copy(view.earth.matrixWorld).invert();
			eye.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(earthInverse);
			const kmPerUnit = EARTH_RADIUS_KM / view.earth.matrixWorld.getMaxScaleOnAxis();
			const heightKm = (eye.length() - 1) * EARTH_RADIUS_KM;
			const fov = (camera as Camera & { fov?: number }).fov ?? 35;
			const cssAngle = (2 * Math.tan((fov * DEG) / 2)) / Math.max(1, view.height);
			// The points looked at: the ground at a screen height, never further than the point seen at the
			// steepest tilt (`lookedAt`). The coarse windows centre on the screen centre; the fine ones lower
			// down, where the nearer ground is magnified. `slant` keeps the distance (km) to the last one.
			let slant = 0;
			const groundAt = (ndcY: number): [number, number] => {
				dir.set(0, ndcY, 0.5).unproject(camera as Camera & { projectionMatrixInverse: Matrix4 }).applyMatrix4(earthInverse).sub(eye).normalize();
				lookedAt(eye, dir, 1, look);
				slant = look.distanceTo(eye) * EARTH_RADIUS_KM;
				return [Math.asin(look.y) / DEG, Math.atan2(-look.z, look.x) / DEG];
			};
			const centre = groundAt(0);
			const shown = (opacity.uniforms.cloudShown?.value ?? 0) > 0.5;
			const relief = shown ? reliefFade(slant * cssAngle) : 0;
			const shadow = shown ? shadowFade(heightKm) : 0;
			uniforms.reliefOn.value = relief;
			uniforms.shadowOn.value = shadow;
			frame++;
			if (relief <= 0 && shadow <= 0) return;
			uniforms.reliefKmPerUnit.value = kmPerUnit * cssAngle;
			const near = within(centre, groundAt(NEAR_SCREEN_Y), NEAR_MAX_KM);
			const pointFor = (k: number) => (k < NEAR_WINDOWS ? near : centre);
			const wanted = (k: number): [number, number] => {
				const q = placed[k];
				return q && kmBetween(q, pointFor(k)) < SNAP_TEXELS * WINDOW_TEXEL_KM[k] ? q : pointFor(k);
			};
			sunDir.value.copy(view.sun).normalize();
			// Only the windows the relief light reads, down to the bottom of the screen where pixels are
			// smallest, one at a time: more often while the ground shows their shadows.
			groundAt(-1);
			const first = finestReliefWindow(slant * cssAngle);
			for (let k = 0; k < first; k++) if (placed[k]) empty(k);
			const shadows = shadow > 0;
			const shared = inputs(shadows);
			const missing = signatures.map((sig) => !sig);
			const stale = () => WINDOW_TEXEL_KM.map((_, k) => signatures[k] !== signature(k, ...wanted(k), shared));
			const next = windowToBake(missing, stale, first, frame, shadows ? 2 : 4, shadows ? 32 : 128);
			if (next < 0) return;
			const target = renderer.getRenderTarget();
			const autoClear = renderer.autoClear;
			renderer.autoClear = false;
			bake(renderer, next, ...wanted(next), shadows);
			renderer.setRenderTarget(target);
			renderer.autoClear = autoClear;
		},
		hide() {
			uniforms.shadowOn.value = 0;
			uniforms.reliefOn.value = 0;
		},
		styleCheck(renderer, k = 0) {
			if (!placed[k]) throw new Error('styleCheck needs the window baked: bring the camera closer');
			const target = renderer.getRenderTarget();
			bakeWindow.value.copy(windows[k]);
			styleUniforms.texelKm.value = WINDOW_TEXEL_KM[k];
			taps.value.set(...bakeTaps(k));
			const styled = new WebGLRenderTarget(texels, texels, { depthBuffer: false, type: HalfFloatType });
			draw(renderer, rawMaterial, raw);
			draw(renderer, styleMaterial, styled);
			const read = (from: WebGLRenderTarget) => {
				const half = new Uint16Array(texels * texels * 4);
				renderer.readRenderTargetPixels(from, 0, 0, texels, texels, half);
				return Float32Array.from(half, (h) => DataUtils.fromHalfFloat(h));
			};
			const bounds = styleBounds(read(raw), read(styled), texels, WINDOW_TEXEL_KM[k]);
			styled.dispose();
			renderer.setRenderTarget(target);
			return bounds;
		},
		dispose() {
			for (const t of [field, sun, raw, reliefLight, spread]) t.dispose();
			for (const m of [rawMaterial, styleMaterial, sunMaterial, spreadMaterial, reliefMaterial]) m.dispose();
			quad.geometry.dispose();
		},
	};
	return volume;
}
