import { Color, DataTexture, FrontSide, type IUniform, Mesh, RedFormat, ShaderMaterial, SphereGeometry, type Texture, Vector2, Vector3, Vector4 } from 'three';
import { CLOUD_LIGHT } from '../lightning/cloud-light';
import { sunDirection } from '../sun';
import { MOON_CLOUD_COLOR, twilightUniforms } from '../twilight';
import { CLOUD_DAY_COLOR, CLOUD_SHELL_KM, CLOUD_TERMINATOR_TINT, CLOUD_WARM_TINT, HANDOFF_TOP_KM } from './bounds';
import { cloudsFragmentShader, cloudsVertexShader } from './clouds.glsl';
import { type CloudDetail, type DetailSource, NEUTRAL_RELIEF } from './detail';
import { type CloudFrame, disposeFrame } from './frame';
import { browserStorage, type PreferenceStorage, readCloudsVisible, writeCloudsVisible } from './preference';
import { blendPair, easePosition, framePosition, MAX_CLOUD_FRAMES } from './timeline';

export { CLOUD_SHELL_KM } from './bounds';
export { cloudOpacityGlsl } from './clouds.glsl';
export { type CloudFrame, loadCloudFrame } from './frame';

const EARTH_RADIUS_KM = 6371;
const DEG = Math.PI / 180;


/** GMGSI covers 72.7° S to 72.7° N (ADR 0007); the layer fades out before that edge. */
export const CLOUD_FADE_LATITUDES = [66, 72.7] as const;

/** Draws before the atmosphere (0) so it hazes the clouds, and before lightning (1). */
export const CLOUDS_RENDER_ORDER = -1;

/** Beyond this distance from every frame, the scene time has no honest cloud picture: the layer hides. */
export const CLOUD_MAX_GAP_MS = 3 * 3_600_000;

export interface CloudsOptions {
	radius?: number;
	altitudeKm?: number;
	widthSegments?: number;
	heightSegments?: number;
	/** Texture anisotropy; capped by the GPU. */
	anisotropy?: number;
	/** Smooth cubic filtering (four taps instead of one). */
	bicubic?: boolean;
	/** Where the on/off choice persists; null keeps it in memory only. */
	storage?: PreferenceStorage | null;
	/** Frames kept on the GPU. */
	maxFrames?: number;
	/** Finer tiles near the camera, when the frames have them. */
	detail?: CloudDetail;
	/** Light the clouds with the relief rendered with the frames (ADR 0044). */
	bakedRelief?: boolean;
}

export interface Clouds {
	mesh: Mesh;
	readonly visible: boolean;
	/** Observation time (UTC ms) of the frame mostly shown, or null when none is shown. */
	readonly frameTime: number | null;
	/** Observation times of the frames held, ascending. */
	readonly frameTimes: readonly number[];
	/**
	 * Adds a frame to the timeline; the layer crossfades between the frames around the scene time.
	 * It owns the texture: a frame with the same time replaces it, the oldest beyond the limit are disposed.
	 */
	setFrame(frame: CloudFrame): void;
	/** Keep only these observation times, disposing every other texture. */
	retainFrames(times: readonly number[]): void;
	/** Drops the frames without pictures; false when there is none. */
	dropEmpty(): boolean;
	/** Turns the layer on or off and remembers the choice. */
	setVisible(visible: boolean): void;
	/** Points the sun at its position for a UTC instant in milliseconds. */
	setTime(utcMs: number): void;
	/** Flash glow map over a window of the globe that lights the clouds from inside; null turns it off. */
	setFlashLight(light: { map: Texture; window: Vector4 } | null): void;
	/** Detail tiles of the two frames being blended, while the layer shows. */
	detailFrames(): readonly [DetailSource | null, DetailSource | null];
	/** A frame being blended came without its relief light. */
	readonly unlit: boolean;
	/** Cloud-top height tiles of the two frames being blended (ADR 0028). */
	heightFrames(): readonly [DetailSource | null, DetailSource | null];
	/** Cold top files of the two frames being blended and the share of the second, shown or not; null when no frame is near the scene time (ADR 0038). */
	coldTopFrames(): { a: string | null; b: string | null; mix: number } | null;
	/** Share of the flat layer drawn, 0 to 1, as the volume takes over near the ground. */
	setFlatShown(share: number): void;
	/** Hands the clouds over to the volume (ADR 0031) wherever its field knows their heights. */
	useVolume(uniforms: Record<string, IUniform>): void;
	/**
	 * What another material needs to read the cloud opacity: share these uniforms and defines and
	 * include `cloudOpacityGlsl`. They follow the layer: frames, blend, detail and visibility.
	 */
	readonly opacity: { uniforms: Record<string, IUniform>; defines: Record<string, string> };
	dispose(): void;
}

export function cloudShellRadius(radius: number, altitudeKm = CLOUD_SHELL_KM): number {
	return radius * (1 + altitudeKm / EARTH_RADIUS_KM);
}

/** Cloud opacity shell above the Earth; add it as a child of the Earth mesh. */
export function createClouds(
	maxAnisotropy: number,
	{
		radius = 1,
		altitudeKm = CLOUD_SHELL_KM,
		widthSegments = 128,
		heightSegments = 64,
		anisotropy = 8,
		bicubic = true,
		storage = browserStorage(),
		maxFrames = MAX_CLOUD_FRAMES,
		detail,
		bakedRelief = false,
	}: CloudsOptions = {},
): Clouds {
	const geometry = new SphereGeometry(cloudShellRadius(radius, altitudeKm), widthSegments, heightSegments);
	const twilight = twilightUniforms();
	const noRelief = new DataTexture(new Uint8Array([NEUTRAL_RELIEF]), 1, 1, RedFormat);
	noRelief.needsUpdate = true;
	const opacity = {
		uniforms: {
			cloudMap: { value: null as Texture | null },
			cloudMapNext: { value: null as Texture | null },
			cloudMix: { value: 0 },
			cloudMaxOpacity: { value: 0.92 },
			cloudFadeLatitudes: { value: new Vector2(...CLOUD_FADE_LATITUDES.map((lat) => Math.sin(lat * DEG))) },
			cloudShown: { value: 0 },
			...(bakedRelief ? { cloudRelief: { value: noRelief as Texture }, cloudReliefNext: { value: noRelief as Texture } } : {}),
			...detail?.uniforms,
		},
		defines: {
			...(bicubic ? { BICUBIC: '' } : {}),
			...(detail ? { DETAIL: '' } : {}),
			...(bakedRelief ? { BAKED_RELIEF: '' } : {}),
		} as Record<string, string>,
	};
	const material = new ShaderMaterial({
		vertexShader: cloudsVertexShader,
		fragmentShader: cloudsFragmentShader,
		uniforms: {
			...opacity.uniforms,
			sunDirection: { value: new Vector3(1, 0, 0) },
			twilightEdges: { value: new Vector4(...twilight.edges) },
			twilightWeights: { value: new Vector4(...twilight.weights) },
			twilightSoftness: { value: twilight.softness },
			sunDip: { value: Math.sin(Math.acos(1 / (1 + altitudeKm / EARTH_RADIUS_KM))) },
			dayColor: { value: new Color(...CLOUD_DAY_COLOR) },
			twilightColor: { value: new Color(0.03, 0.036, 0.05) },
			nightColor: { value: new Color(...MOON_CLOUD_COLOR) },
			warmTint: { value: new Color(...CLOUD_WARM_TINT) },
			terminatorTint: { value: CLOUD_TERMINATOR_TINT },
			limbThickening: { value: 0.6 },
			flashLight: { value: null },
			flashWindow: { value: new Vector4(0, 0, Math.PI, Math.PI / 2) },
			flashColor: { value: new Color('#dfe6ff') },
			flashGain: { value: 0 },
			flatShown: { value: 1 },
			handoffRadius: { value: cloudShellRadius(radius, HANDOFF_TOP_KM) },
		},
		defines: opacity.defines,
		side: FrontSide,
		transparent: true,
		depthWrite: false,
	});
	const mesh = new Mesh(geometry, material);
	mesh.renderOrder = CLOUDS_RENDER_ORDER;

	const frames: CloudFrame[] = [];
	let position = Number.NaN;
	let sceneTime = Number.NaN;
	let visible = readCloudsVisible(storage);
	let disposed = false;
	const covered = () =>
		frames.length > 0 &&
		(!Number.isFinite(sceneTime) || frames.some((f) => Math.abs(f.time - sceneTime) <= CLOUD_MAX_GAP_MS));
	const syncVisibility = () => {
		mesh.visible = visible && covered();
		opacity.uniforms.cloudShown.value = mesh.visible ? 1 : 0;
	};
	syncVisibility();

	const target = () =>
		Number.isFinite(sceneTime) ? framePosition(frames.map((f) => f.time), sceneTime) : frames.length - 1;

	const shownTime = () => {
		const { a, b, mix } = blendPair(position, frames.length);
		return frames[a].time + (frames[b].time - frames[a].time) * mix;
	};

	const show = () => {
		if (frames.length === 0) return;
		const { a, b, mix } = blendPair(position, frames.length);
		material.uniforms.cloudMap.value = frames[a].texture;
		material.uniforms.cloudMapNext.value = frames[b].texture;
		material.uniforms.cloudMix.value = mix;
		if (!bakedRelief) return;
		material.uniforms.cloudRelief.value = frames[a].relief ?? noRelief;
		material.uniforms.cloudReliefNext.value = frames[b].relief ?? noRelief;
	};

	const detailFrames = (): readonly [DetailSource | null, DetailSource | null] => {
		if (!mesh.visible || frames.length === 0) return [null, null];
		const { a, b } = blendPair(position, frames.length);
		return [frames[a].detail ?? null, frames[b].detail ?? null];
	};

	const retainFrames = (times: readonly number[]) => {
		const shown = mesh.visible && frames.length > 0 ? shownTime() : Number.NaN;
		for (let i = frames.length - 1; i >= 0; i--) {
			if (!times.includes(frames[i].time)) disposeFrame(frames.splice(i, 1)[0]);
		}
		position = Number.isFinite(shown) && frames.length > 0 ? framePosition(frames.map((f) => f.time), shown) : target();
		if (frames.length === 0) {
			material.uniforms.cloudMap.value = null;
			material.uniforms.cloudMapNext.value = null;
		} else show();
		syncVisibility();
	};

	return {
		mesh,
		opacity,
		get visible() {
			return visible;
		},
		get frameTime() {
			if (!covered()) return null;
			return frames[Math.min(Math.round(position), frames.length - 1)].time;
		},
		get frameTimes() {
			return frames.map((f) => f.time);
		},
		setFrame(next) {
			if (disposed) return disposeFrame(next);
			for (const texture of [next.texture, next.relief]) {
				if (!texture) continue;
				texture.anisotropy = Math.min(anisotropy, maxAnisotropy);
				texture.needsUpdate = true;
			}
			const shown = mesh.visible ? shownTime() : Number.NaN;
			const same = frames.findIndex((f) => f.time === next.time);
			if (same >= 0) {
				if (frames[same].texture !== next.texture) disposeFrame(frames[same]);
				frames[same] = next;
			} else {
				frames.push(next);
				frames.sort((x, y) => x.time - y.time);
			}
			while (frames.length > Math.max(maxFrames, 1)) disposeFrame(frames.shift() as CloudFrame);
			// Keep showing the same instant, if any is on screen; the next setTime eases toward the new target.
			position = Number.isFinite(shown) ? framePosition(frames.map((f) => f.time), shown) : target();
			show();
			syncVisibility();
		},
		retainFrames,
		dropEmpty() {
			const full = frames.filter((f) => !f.empty);
			if (full.length === frames.length) return false;
			retainFrames(full.map((f) => f.time));
			return true;
		},
		setVisible(next) {
			visible = next;
			writeCloudsVisible(storage, next);
			syncVisibility();
		},
		setTime(utcMs) {
			material.uniforms.sunDirection.value.set(...sunDirection(new Date(utcMs)));
			// Eases on scene time, so a paused or rendered clock gives the same picture every time.
			const previous = sceneTime;
			sceneTime = utcMs;
			syncVisibility();
			if (frames.length === 0) return;
			position = Number.isFinite(previous)
				? easePosition(position, target(), Math.abs(utcMs - previous) / 1000)
				: target();
			show();
		},
		detailFrames,
		get unlit() {
			if (frames.length === 0) return false;
			const { a, b } = blendPair(position, frames.length);
			return !frames[a].relief || !frames[b].relief;
		},
		heightFrames() {
			const [a, b] = detailFrames();
			return [a?.heights ?? null, b?.heights ?? null];
		},
		coldTopFrames() {
			if (!covered()) return null;
			const { a, b, mix } = blendPair(position, frames.length);
			return { a: frames[a].coldTops ?? null, b: frames[b].coldTops ?? null, mix };
		},
		setFlatShown(share) {
			material.uniforms.flatShown.value = share;
			material.visible = share > 0.001;
		},
		useVolume(uniforms) {
			Object.assign(material.uniforms, uniforms);
			material.needsUpdate = true;
		},
		setFlashLight(light) {
			material.uniforms.flashLight.value = light?.map ?? null;
			if (light) material.uniforms.flashWindow.value = light.window;
			material.uniforms.flashGain.value = light ? CLOUD_LIGHT.gain : 0;
		},
		dispose() {
			disposed = true;
			for (const f of frames.splice(0)) disposeFrame(f);
			noRelief.dispose();
			geometry.dispose();
			material.dispose();
		},
	};
}
