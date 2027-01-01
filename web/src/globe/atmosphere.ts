import {
	ClampToEdgeWrapping,
	CustomBlending,
	DataTexture,
	DataUtils,
	FrontSide,
	HalfFloatType,
	LinearFilter,
	Mesh,
	NoBlending,
	OneFactor,
	RGBAFormat,
	Scene,
	ShaderMaterial,
	SphereGeometry,
	SrcAlphaFactor,
	type Texture,
	ZeroFactor,
	Vector2,
	Vector3,
	WebGLRenderTarget,
	type Camera,
	type WebGLRenderer,
} from 'three';
import { atmosphereFragmentShader, atmosphereVertexShader } from './atmosphere.glsl';
import { sunDirection } from './sun';

export interface Atmosphere {
	mesh: Mesh;
	/** Points the sun at its position for a UTC instant in milliseconds. */
	setTime(utcMs: number): void;
	/** Samples along the view ray and toward the sun. */
	setSteps(steps: readonly [number, number]): void;
	/** Share of the haze shown, 0 over the map. */
	setShown(share: number): void;
	/** Prepares the haze inside the disc; call once per frame before the main render. */
	prepare(renderer: WebGLRenderer, camera: Camera): void;
	dispose(): void;
}

const EARTH_RADIUS_M = 6_371_000;

/** Heights are stretched so the limb stays a few pixels wide; coefficients shrink to keep optical depths real. */
export const HEIGHT_SCALE = 2.5;

/** Earth's atmosphere in metres and per metre (Bruneton 2017 values, aerosols doubled for horizon haze). */
export const EARTH_ATMOSPHERE = {
	top: 60_000,
	rayleighHeight: 8_000,
	mieHeight: 1_200,
	rayleighScattering: [5.802e-6, 13.558e-6, 33.1e-6],
	mieScattering: 8e-6,
	mieAnisotropy: 0.8,
	ozoneAbsorption: [0.65e-6, 1.881e-6, 0.085e-6],
	ozoneCenter: 25_000,
	ozoneWidth: 15_000,
} as const;

/** Atmosphere parameters in units of the globe radius. */
export function atmosphereParameters(radius: number, heightScale = HEIGHT_SCALE) {
	const a = EARTH_ATMOSPHERE;
	const length = (m: number) => (m / EARTH_RADIUS_M) * radius * heightScale;
	const coefficient = (perM: number) => (perM * EARTH_RADIUS_M) / radius / heightScale;
	return {
		planetRadius: radius,
		atmosphereRadius: radius + length(a.top),
		rayleighHeight: length(a.rayleighHeight),
		mieHeight: length(a.mieHeight),
		rayleighScattering: new Vector3(...a.rayleighScattering.map(coefficient)),
		mieScattering: coefficient(a.mieScattering),
		mieAnisotropy: a.mieAnisotropy,
		ozoneAbsorption: new Vector3(...a.ozoneAbsorption.map(coefficient)),
		ozoneCenter: length(a.ozoneCenter),
		ozoneWidth: length(a.ozoneWidth),
	};
}

/** Full size over the size of the pass inside the disc. */
const INNER_SCALE = 4;

const DEPTH_WIDTH = 256;
const DEPTH_HEIGHT = 128;

/** Air between a point and space toward the sun (Rayleigh, Mie, ozone), by sun angle and height, so the shader reads it instead of marching. */
export function sunDepths(p: ReturnType<typeof atmosphereParameters>, steps: number, width = DEPTH_WIDTH, height = DEPTH_HEIGHT): Float32Array {
	const out = new Float32Array(width * height * 4);
	for (let y = 0; y < height; y++) {
		const v = (y + 0.5) / height;
		const r = p.planetRadius + v * v * (p.atmosphereRadius - p.planetRadius);
		for (let x = 0; x < width; x++) {
			const u = ((x + 0.5) / width) * 2 - 1;
			const mu = Math.sign(u) * u * u;
			const b = r * mu;
			const step = (Math.sqrt(b * b - r * r + p.atmosphereRadius ** 2) - b) / steps;
			const at = (y * width + x) * 4;
			for (let i = 0; i < steps; i++) {
				const t = (i + 0.5) * step;
				const h = Math.max(Math.sqrt(r * r + 2 * b * t + t * t) - p.planetRadius, 0);
				out[at] += Math.exp(-h / p.rayleighHeight) * step;
				out[at + 1] += Math.exp(-h / p.mieHeight) * step;
				out[at + 2] += Math.max(0, 1 - Math.abs(h - p.ozoneCenter) / p.ozoneWidth) * step;
			}
		}
	}
	return out;
}

function depthTexture(values: Float32Array): DataTexture {
	const texture = new DataTexture(Uint16Array.from(values, DataUtils.toHalfFloat), DEPTH_WIDTH, DEPTH_HEIGHT, RGBAFormat, HalfFloatType);
	texture.wrapS = texture.wrapT = ClampToEdgeWrapping;
	texture.minFilter = texture.magFilter = LinearFilter;
	texture.needsUpdate = true;
	return texture;
}

/** Scattering shell around the globe; add it as a child of the Earth mesh. */
export function createAtmosphere(radius = 1, steps: readonly [number, number] = [16, 6]): Atmosphere {
	const parameters = atmosphereParameters(radius);
	const geometry = new SphereGeometry(parameters.atmosphereRadius, 96, 48);
	const uniforms = Object.fromEntries(Object.entries(parameters).map(([key, value]) => [key, { value }]));
	const material = new ShaderMaterial({
		vertexShader: atmosphereVertexShader,
		fragmentShader: atmosphereFragmentShader,
		uniforms: { ...uniforms, sunDirection: { value: new Vector3(1, 0, 0) }, sunIntensity: { value: 14 }, photoShown: { value: 1 }, sunDepthMap: { value: null as DataTexture | null }, innerMap: { value: null as Texture | null }, innerSize: { value: new Vector2(1, 1) } },
		side: FrontSide,
		transparent: true,
		depthWrite: false,
		blending: CustomBlending,
		blendSrc: OneFactor,
		blendDst: SrcAlphaFactor,
		blendSrcAlpha: ZeroFactor,
		blendDstAlpha: OneFactor,
	});
	const innerMaterial = new ShaderMaterial({
		vertexShader: atmosphereVertexShader,
		fragmentShader: atmosphereFragmentShader,
		uniforms: material.uniforms,
		side: FrontSide,
		blending: NoBlending,
		depthTest: false,
		depthWrite: false,
	});
	const innerMesh = new Mesh(geometry, innerMaterial);
	innerMesh.matrixAutoUpdate = false;
	const innerScene = new Scene();
	innerScene.add(innerMesh);
	let inner: WebGLRenderTarget | null | undefined;
	const setSteps = ([primary, light]: readonly [number, number]) => {
		material.defines = { PRIMARY_STEPS: primary, ...(inner ? { INNER: '' } : {}) };
		innerMaterial.defines = { PRIMARY_STEPS: primary, INNER_PASS: '' };
		innerMaterial.needsUpdate = true;
		material.uniforms.sunDepthMap.value?.dispose();
		material.uniforms.sunDepthMap.value = depthTexture(sunDepths(parameters, light));
		material.needsUpdate = true;
	};
	const setShown = (share: number) => {
		material.uniforms.photoShown.value = share;
		mesh.visible = share > 0.001;
	};
	setSteps(steps);
	const mesh = new Mesh(geometry, material);

	return {
		mesh,
		setTime(utcMs) {
			material.uniforms.sunDirection.value.set(...sunDirection(new Date(utcMs)));
		},
		setSteps,
		setShown,
		prepare(renderer, camera) {
			if (!mesh.visible || inner === null) return;
			if (!inner) {
				if (!renderer.extensions.has('EXT_color_buffer_float')) {
					inner = null;
					return;
				}
				inner = new WebGLRenderTarget(1, 1, { type: HalfFloatType, depthBuffer: false });
				material.uniforms.innerMap.value = inner.texture;
				material.defines.INNER = '';
				material.needsUpdate = true;
			}
			const size = renderer.getDrawingBufferSize(material.uniforms.innerSize.value);
			inner.setSize(Math.ceil(size.x / INNER_SCALE), Math.ceil(size.y / INNER_SCALE));
			mesh.updateWorldMatrix(true, false);
			innerMesh.matrix.copy(mesh.matrixWorld);
			renderer.setRenderTarget(inner);
			renderer.render(innerScene, camera);
			renderer.setRenderTarget(null);
		},
		dispose() {
			inner?.dispose();
			innerMaterial.dispose();
			geometry.dispose();
			material.uniforms.sunDepthMap.value?.dispose();
			material.dispose();
		},
	};
}
