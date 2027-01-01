import {
	AddEquation,
	type BufferAttribute,
	type Camera,
	Color,
	CustomBlending,
	HalfFloatType,
	InstancedBufferGeometry,
	type InstancedInterleavedBuffer,
	InterleavedBufferAttribute,
	type IUniform,
	Matrix4,
	MaxEquation,
	Mesh,
	OneFactor,
	OneMinusSrcAlphaFactor,
	PlaneGeometry,
	Scene,
	ShaderMaterial,
	Vector2,
	WebGLRenderTarget,
	type WebGLRenderer,
} from 'three';
import type { AgeLook } from './age-looks';
import { FLASH_STRIDE } from './instances';
import { intensityGlsl } from './intensity';
import { zoomGlsl } from './zoom';

/** Instances to draw, oldest first: two ranges where the window wraps around the buffer. */
export type FlashRanges = readonly { start: number; count: number }[];

export const AGE_FIELD = {
	/** Size of the field over the drawing buffer. */
	resolution: 0.5,
	/** Falloff of a flash, over the squared share of its glow radius. */
	sharpness: 20,
	/** Opacity of a flash at birth and at the end of the window, and the share of the window where it starts to fade out. */
	level: [0.9, 0.66],
	fadeFrom: 0.92,
	/** Seconds of scene time a flash takes to appear, under its flicker. */
	birth: 1,
	/** With a still camera the field is drawn again after this much scene time, s. */
	refresh: 0.1,
	/** Bloom of the newest flashes and of the others. */
	bloom: [0.6, 0.2],
} as const;

const STOPS = 6;
const f = (x: number) => x.toFixed(4);

const vertexShader = /* glsl */ `
attribute vec4 flash;
attribute vec4 flashShape;
uniform float time;
uniform float shown;
uniform float window;
uniform float radius;
uniform float lift;
uniform float kmToWorld;
uniform float viewportHeight;
uniform float viewScale;
uniform float fieldHeight;
varying vec2 vCorner;
varying float vAge;
varying float vLevel;
varying float vSharpness;
${intensityGlsl}
${zoomGlsl}
void main() {
	float since = time - flash.w;
	vec3 normal = normalize(flash.xyz);
	vec3 center = flash.xyz * radius * (1.0 + lift);
	float facing = smoothstep(0.0, 0.1, dot(normal, normalize(cameraPosition - center)));
	gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
	if (since < 0.0 || since > shown || facing <= 0.0) return;
	vAge = since / window;
	vLevel = facing * smoothstep(0.0, ${f(AGE_FIELD.birth)}, since) * (1.0 - smoothstep(${f(AGE_FIELD.fadeFrom)}, 1.0, since / shown)) * mix(${f(AGE_FIELD.level[0])}, ${f(AGE_FIELD.level[1])}, vAge);
	vec3 east = abs(normal.y) > 0.999 ? vec3(1.0, 0.0, 0.0) : normalize(cross(vec3(0.0, 1.0, 0.0), normal));
	vec3 north = cross(normal, east);
	float kmPerPx = 2.0 * length(cameraPosition - center) / (projectionMatrix[1][1] * viewportHeight) / kmToWorld;
	float size = glowRadiusKm(flashShape.y, flashShape.x, kmPerPx, viewScale);
	// Points stay wider than a pixel of the field, so they do not twinkle as the globe turns.
	float pixels = size / kmPerPx * fieldHeight / viewportHeight;
	vSharpness = clamp(0.6 * pixels * pixels, 6.0, ${f(AGE_FIELD.sharpness)});
	float edge = min(1.0, 2.6 / sqrt(vSharpness));
	vCorner = position.xy * edge;
	gl_Position = projectionMatrix * viewMatrix * vec4(center + (east * vCorner.x + north * vCorner.y) * size * kmToWorld, 1.0);
}
`;

/** Red over green is the age on top, green how much the flashes cover together, alpha the strongest one. */
const fragmentShader = /* glsl */ `
varying vec2 vCorner;
varying float vAge;
varying float vLevel;
varying float vSharpness;
void main() {
	float r2 = dot(vCorner, vCorner);
	float edge = r2 * max(1.0, vSharpness / 6.76);
	if (edge >= 1.0) discard;
	float k = vLevel * exp(-vSharpness * r2) * (1.0 - edge);
	gl_FragColor = vec4(vAge * k, k, 0.0, k);
}
`;

const compositeFragment = /* glsl */ `
uniform sampler2D field;
uniform float at[${STOPS}];
uniform vec3 stops[${STOPS}];
uniform bool glowing;
varying vec2 vUv;
void main() {
	vec4 s = texture2D(field, vUv);
	if (s.a <= 0.002) discard;
	float age = s.r / max(s.g, 1e-5);
	// Alone a flash keeps its shape; where many overlap, they close up into the storm.
	float a = mix(s.a, 1.0, s.g * s.g * s.g) * smoothstep(0.0, 0.05, s.a);
	vec3 c = stops[0];
	for (int i = 1; i < ${STOPS}; i++) c = mix(c, stops[i], clamp((age - at[i - 1]) / (at[i] - at[i - 1]), 0.0, 1.0));
	if (glowing) {
		gl_FragColor = vec4(c * a * a * mix(${f(AGE_FIELD.bloom[0])}, ${f(AGE_FIELD.bloom[1])}, smoothstep(0.02, 0.35, age)), a);
		return;
	}
	// Mixed in the colours of the screen, or a dark flash would get a bright rim. Alpha covers the light, for the map under the canvas (see lightAlphaGlsl).
	float cover = linearToOutputTexel(vec4(vec3(a), 1.0)).r;
	gl_FragColor = vec4(linearToOutputTexel(vec4(c, 1.0)).rgb * cover, cover);
}
`;

export interface AgeField {
	/** Draws the field over the globe; child of the lightning mesh. */
	mesh: Mesh;
	look: AgeLook;
	/** `shownS` seconds of flashes, coloured over `windowS`; 0 hides the field. */
	update(shownS: number, windowS: number, ranges: FlashRanges): void;
	/** Redraws the field when something changed; call once per frame before the main render. */
	render(renderer: WebGLRenderer, camera: Camera): void;
	dispose(): void;
}

/**
 * Past flashes in the shape of their glow, coloured by age, the newest on top. One pass over the flashes, in time
 * order, into a small target; then one over the screen. So 30 minutes cost less than the additive glow they replace.
 */
export function createAgeField(
	corners: Pick<InstancedBufferGeometry, 'attributes' | 'index'>,
	buffer: InstancedInterleavedBuffer,
	shared: Record<string, IUniform>,
	initial: AgeLook,
): AgeField {
	const uniforms = {
		time: shared.time,
		radius: shared.radius,
		lift: shared.lift,
		kmToWorld: shared.kmToWorld,
		viewportHeight: shared.viewportHeight,
		viewScale: shared.viewScale,
		shown: { value: 0 },
		window: { value: 1 },
		fieldHeight: { value: 1 },
	};
	const pass = new ShaderMaterial({
		vertexShader,
		fragmentShader,
		uniforms,
		transparent: true,
		depthTest: false,
		depthWrite: false,
		blending: CustomBlending,
		blendEquation: AddEquation,
		blendSrc: OneFactor,
		blendDst: OneMinusSrcAlphaFactor,
		blendEquationAlpha: MaxEquation,
		blendSrcAlpha: OneFactor,
		blendDstAlpha: OneFactor,
	});
	const scene = new Scene();
	const parts = [0, 1].map((order) => {
		const geometry = new InstancedBufferGeometry();
		geometry.setAttribute('position', corners.attributes.position as BufferAttribute);
		geometry.setIndex(corners.index);
		geometry.instanceCount = 0;
		const mesh = new Mesh(geometry, pass);
		mesh.frustumCulled = false;
		mesh.renderOrder = order;
		scene.add(mesh);
		return { mesh, geometry, start: -1 };
	});
	const target = new WebGLRenderTarget(2, 2, { type: HalfFloatType, depthBuffer: false });
	const composite = new ShaderMaterial({
		vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
		fragmentShader: compositeFragment,
		uniforms: {
			field: { value: target.texture },
			at: { value: [] as number[] },
			stops: { value: [] as Color[] },
			glowing: { value: false },
		},
		transparent: true,
		premultipliedAlpha: true,
		depthTest: false,
		depthWrite: false,
		blending: CustomBlending,
		blendEquation: AddEquation,
		blendSrc: OneFactor,
		blendDst: OneMinusSrcAlphaFactor,
	});
	const mesh = new Mesh(new PlaneGeometry(2, 2), composite);
	mesh.frustumCulled = false;
	mesh.renderOrder = 0.4;
	mesh.visible = false;
	mesh.onBeforeRender = (_renderer, _scene, camera) => {
		composite.uniforms.glowing.value = camera.layers.mask !== 1;
		composite.uniformsNeedUpdate = true;
	};

	let look = initial;
	const applyLook = () => {
		composite.uniforms.at.value = look.stops.map(([at]) => at);
		composite.uniforms.stops.value = look.stops.map(([, hex]) => new Color(hex));
	};
	applyLook();

	const size = new Vector2();
	const clear = new Color();
	const view = new Matrix4();
	const seen = new Matrix4();
	let drawnAt = Number.NaN;
	let drawnFlashes = -1;
	let drawnShown = -1;

	return {
		mesh,
		get look() {
			return look;
		},
		set look(next) {
			look = next;
			applyLook();
		},
		update(shownS, windowS, ranges) {
			mesh.visible = shownS > 0;
			if (!mesh.visible) return;
			uniforms.shown.value = shownS;
			uniforms.window.value = Math.max(windowS, shownS);
			parts.forEach((part, i) => {
				const { start, count } = ranges[i] ?? { start: 0, count: 0 };
				part.geometry.instanceCount = count;
				part.mesh.visible = count > 0;
				if (start === part.start) return;
				part.start = start;
				part.geometry.setAttribute('flash', new InterleavedBufferAttribute(buffer, 4, start * FLASH_STRIDE));
				part.geometry.setAttribute('flashShape', new InterleavedBufferAttribute(buffer, 4, start * FLASH_STRIDE + 4));
			});
		},
		render(renderer, camera) {
			if (!mesh.visible) {
				drawnAt = Number.NaN;
				return;
			}
			uniforms.viewportHeight.value = renderer.getSize(size).y;
			renderer.getDrawingBufferSize(size).multiplyScalar(AGE_FIELD.resolution).ceil();
			camera.updateMatrixWorld();
			view.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
			const flashes = parts[0].geometry.instanceCount + parts[1].geometry.instanceCount;
			const still = view.equals(seen) && size.x === target.width && size.y === target.height
				&& Math.abs(uniforms.time.value - drawnAt) < AGE_FIELD.refresh && flashes === drawnFlashes && uniforms.shown.value === drawnShown;
			if (still) return;
			seen.copy(view);
			drawnAt = uniforms.time.value;
			drawnFlashes = flashes;
			drawnShown = uniforms.shown.value;
			target.setSize(size.x, size.y);
			uniforms.fieldHeight.value = size.y;
			const previous = renderer.getRenderTarget();
			const alpha = renderer.getClearAlpha();
			renderer.getClearColor(clear);
			renderer.setClearColor(0, 0);
			renderer.setRenderTarget(target);
			renderer.clear(true, false, false);
			renderer.render(scene, camera);
			renderer.setRenderTarget(previous);
			renderer.setClearColor(clear, alpha);
		},
		dispose() {
			target.dispose();
			pass.dispose();
			composite.dispose();
			mesh.geometry.dispose();
			for (const { geometry } of parts) geometry.dispose();
		},
	};
}
