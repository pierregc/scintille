import {
	AddEquation, type Camera, Color, CustomBlending, HalfFloatType, type InstancedBufferGeometry, type IUniform, MaxEquation, Mesh, OneFactor, OneMinusSrcAlphaFactor,
	PlaneGeometry, Scene, ShaderMaterial, Vector2, WebGLRenderTarget, type WebGLRenderer, ZeroFactor,
} from 'three';
import { intensityGlsl } from './intensity';
import { zoomGlsl } from './zoom';

/** Colours by share of the window elapsed: white at birth, blue at the end. */
export const AGE_BLUES: readonly (readonly [number, string])[] = [
	[0, '#ffffff'], [0.03, '#eaf2ff'], [0.12, '#a3caff'], [0.3, '#4f8fff'], [0.6, '#2c60ee'], [1, '#2548c6'],
];

const vertexShader = /* glsl */ `
attribute vec4 flash;
attribute vec4 flashShape;
uniform float time;
uniform float window;
uniform float radius;
uniform float lift;
uniform float kmToWorld;
uniform float viewportHeight;
uniform float viewScale;
uniform float nearGlowLevel;
uniform float glowLevel;
uniform float gain;
varying vec2 vCorner;
varying float vAge;
varying float vLevel;
varying float vSum;
${intensityGlsl}
${zoomGlsl}
void main() {
	float age = (time - flash.w) / max(window, 1e-3);
	vec3 normal = normalize(flash.xyz);
	vec3 center = flash.xyz * radius * (1.0 + lift);
	float facing = smoothstep(0.0, 0.1, dot(normal, normalize(cameraPosition - center)));
	if (window <= 0.0 || age < 0.0 || age > 1.0 || facing <= 0.0) {
		gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
		return;
	}
	vec3 east = abs(normal.y) > 0.999 ? vec3(1.0, 0.0, 0.0) : normalize(cross(vec3(0.0, 1.0, 0.0), normal));
	vec3 north = cross(normal, east);
	float kmPerPx = 2.0 * length(cameraPosition - center) / (projectionMatrix[1][1] * viewportHeight) / kmToWorld;
	float size = glowRadiusKm(flashShape.y, flashShape.x, kmPerPx, viewScale) * kmToWorld;
	gl_Position = projectionMatrix * viewMatrix * vec4(center + (east * position.x + north * position.y) * size, 1.0);
	vCorner = position.xy;
	vAge = age;
	vLevel = facing * smoothstep(0.0, 1.0, time - flash.w) * (1.0 - smoothstep(0.9, 1.0, age)) * mix(1.0, 0.7, age);
	float viewKmPerPx = kmPerPx * viewScale;
	vSum = gain * vLevel * exp(-3.0 * age) * 0.032 * intensityBrightness(flashShape.x) * glowShare(viewKmPerPx, nearGlowLevel, glowLevel) * faceOnShare(dot(normal, normalize(cameraPosition - center)), viewKmPerPx);
}
`;

const sumFragment = /* glsl */ `
varying vec2 vCorner;
varying float vSum;
void main() {
	float r2 = dot(vCorner, vCorner);
	if (r2 >= 1.0) discard;
	gl_FragColor = vec4(vSum * (exp(-r2 * 12.0) + 0.25 * exp(-r2 * 3.0)) * (1.0 - r2));
}
`;

const coreFragment = /* glsl */ `
varying vec2 vCorner;
varying float vAge;
varying float vLevel;
void main() {
	float r2 = dot(vCorner, vCorner);
	if (r2 >= 1.0) discard;
	gl_FragColor = vec4(vLevel * mix(0.85, 0.62, vAge) * exp(-r2 * mix(20.0, 26.0, vAge)) * (1.0 - r2));
}
`;

const ageFragment = /* glsl */ `
varying vec2 vCorner;
varying float vAge;
varying float vLevel;
void main() {
	float r2 = dot(vCorner, vCorner);
	if (r2 >= 1.0) discard;
	float k = min(1.0, vLevel * 1.2) * (0.94 * exp(-r2 * 9.0) + 0.05 * exp(-r2 * 3.0)) * (1.0 - r2);
	gl_FragColor = vec4(vAge * k, 0.0, 0.0, k);
}
`;

/** Past flashes in today's shape, coloured by age, the newest on top. Prototype: nothing turns it on yet. */
export function createField(geometry: InstancedBufferGeometry, shared: Record<string, IUniform>) {
	const uniforms = {
		time: shared.time, radius: shared.radius, lift: shared.lift, kmToWorld: shared.kmToWorld, viewportHeight: shared.viewportHeight, viewScale: shared.viewScale,
		nearGlowLevel: shared.nearGlowLevel, glowLevel: shared.glowLevel, window: { value: 0 }, gain: { value: 0.85 },
	};
	const base = { vertexShader, uniforms, transparent: true, premultipliedAlpha: true, depthTest: false, depthWrite: false, blending: CustomBlending, blendSrc: OneFactor } as const;
	const passes = [
		new ShaderMaterial({ ...base, fragmentShader: sumFragment, blendEquation: AddEquation, blendDst: OneFactor }),
		new ShaderMaterial({ ...base, fragmentShader: ageFragment, blendEquation: AddEquation, blendDst: OneMinusSrcAlphaFactor }),
		new ShaderMaterial({ ...base, fragmentShader: coreFragment, blendEquation: MaxEquation, blendDst: OneFactor }),
	];
	const scenes = passes.map((material) => {
		const scene = new Scene();
		const mesh = new Mesh(geometry, material);
		mesh.frustumCulled = false;
		scene.add(mesh);
		return scene;
	});
	const targets = passes.map(() => new WebGLRenderTarget(2, 2, { type: HalfFloatType, depthBuffer: false }));
	const material = new ShaderMaterial({
		vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
		fragmentShader: /* glsl */ `
uniform sampler2D light;
uniform sampler2D ages;
uniform sampler2D cores;
uniform float at[6];
uniform vec3 stops[6];
uniform float share;
varying vec2 vUv;
void main() {
	float a = 1.0 - (1.0 - texture2D(cores, vUv).r) * exp(-1.6 * texture2D(light, vUv).r);
	a *= smoothstep(0.0, 0.05, a);
	if (a <= 0.0) discard;
	vec4 u = texture2D(ages, vUv);
	float age = u.a > 0.0 ? u.r / u.a : 1.0;
	vec3 c = stops[0];
	for (int i = 1; i < 6; i++) c = mix(c, stops[i], clamp((age - at[i - 1]) / max(at[i] - at[i - 1], 1e-4), 0.0, 1.0));
	gl_FragColor = vec4(c * a * (share < 1.0 ? mix(0.95, 0.3, smoothstep(0.02, 0.35, age)) * a : 1.0), a);
	#include <colorspace_fragment>
}`,
		uniforms: { share: { value: 1 }, light: { value: targets[0].texture }, ages: { value: targets[1].texture }, cores: { value: targets[2].texture }, at: { value: AGE_BLUES.map(([at]) => at) }, stops: { value: AGE_BLUES.map(([, hex]) => new Color(hex)) } },
		transparent: true, premultipliedAlpha: true, depthTest: false, depthWrite: false, blending: CustomBlending, blendEquation: AddEquation, blendSrc: OneFactor, blendDst: OneMinusSrcAlphaFactor,
		// The canvas alpha stays as it was, for the map below.
		blendSrcAlpha: ZeroFactor, blendDstAlpha: OneFactor,
	});
	const mesh = new Mesh(new PlaneGeometry(2, 2), material);
	mesh.frustumCulled = false;
	mesh.renderOrder = 0.4;
	mesh.visible = false;
	const size = new Vector2();
	mesh.onBeforeRender = (_r, _s, camera) => {
		material.uniforms.share.value = camera.layers.mask === 1 ? 1 : 0.3;
		material.uniformsNeedUpdate = true;
	};
	return {
		mesh,
		uniforms,
		/** Seconds of past flashes drawn, 0 to hide them. */
		set(seconds: number) {
			mesh.visible = seconds > 0;
			uniforms.window.value = seconds;
		},
		render(renderer: WebGLRenderer, camera: Camera) {
			if (!mesh.visible) return;
			renderer.getDrawingBufferSize(size);
			const previous = renderer.getRenderTarget();
			const color = renderer.getClearColor(new Color());
			const alpha = renderer.getClearAlpha();
			renderer.setClearColor(0, 0);
			scenes.forEach((scene, i) => {
				targets[i].setSize(Math.ceil(size.x / 2), Math.ceil(size.y / 2));
				renderer.setRenderTarget(targets[i]);
				renderer.clear(true, false, false);
				renderer.render(scene, camera);
			});
			renderer.setClearColor(color, alpha);
			renderer.setRenderTarget(previous);
		},
		dispose() {
			for (const target of targets) target.dispose();
			for (const pass of [...passes, material]) pass.dispose();
			mesh.geometry.dispose();
		},
	};
}
