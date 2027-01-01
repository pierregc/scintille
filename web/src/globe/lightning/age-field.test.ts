import { Color, InstancedInterleavedBuffer, Mesh, PerspectiveCamera, PlaneGeometry, type InstancedBufferGeometry, type Scene, type ShaderMaterial, Vector2, type WebGLRenderer } from 'three';
import { describe, expect, it, vi } from 'vitest';
import { AGE_FIELD, createAgeField } from './age-field';
import { AGE_LOOKS, ageGradient, readAgeLook, writeAgeLook } from './age-looks';
import { FLASH_STRIDE } from './instances';

const uniform = (value: unknown) => ({ value });

function setup() {
	const buffer = new InstancedInterleavedBuffer(new Float32Array(20 * FLASH_STRIDE), FLASH_STRIDE);
	const shared = { time: uniform(0), radius: uniform(1), lift: uniform(0), kmToWorld: uniform(1), viewportHeight: uniform(1), viewScale: uniform(1) };
	const field = createAgeField(new PlaneGeometry(2, 2) as unknown as InstancedBufferGeometry, buffer, shared, AGE_LOOKS[0]);
	const render = vi.fn<(scene: Scene) => void>();
	const renderer = {
		getSize: (v: Vector2) => v.set(800, 600),
		getDrawingBufferSize: (v: Vector2) => v.set(1600, 1200),
		getRenderTarget: () => null,
		setRenderTarget: () => {},
		getClearColor: (c: Color) => c,
		getClearAlpha: () => 1,
		setClearColor: () => {},
		clear: () => {},
		render,
	} as unknown as WebGLRenderer;
	return { shared, field, render, renderer, camera: new PerspectiveCamera() };
}

describe('createAgeField', () => {
	it('draws the older part first when the window wraps around the buffer', () => {
		const { field, render, renderer, camera } = setup();
		field.update(60, 1800, [{ start: 12, count: 4 }, { start: 0, count: 3 }]);
		field.render(renderer, camera);
		const parts = [...render.mock.calls[0][0].children].sort((a, b) => a.renderOrder - b.renderOrder) as Mesh<InstancedBufferGeometry>[];
		expect(parts.map(({ geometry }) => [(geometry.getAttribute('flash') as unknown as { offset: number }).offset / FLASH_STRIDE, geometry.instanceCount])).toEqual([[12, 4], [0, 3]]);
		field.dispose();
	});

	it('hides without past flashes, and draws again only when something changed', () => {
		const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
		const { field, shared, render, renderer, camera } = setup();
		field.update(0, 1800, []);
		field.render(renderer, camera);
		expect(field.mesh.visible).toBe(false);
		expect(render).not.toHaveBeenCalled();
		field.update(60, 1800, [{ start: 0, count: 3 }]);
		field.render(renderer, camera);
		field.render(renderer, camera);
		expect(render).toHaveBeenCalledTimes(1);
		shared.time.value = 1;
		field.render(renderer, camera);
		expect(render).toHaveBeenCalledTimes(1);
		clock.mockReturnValue(1000 + AGE_FIELD.refreshMs);
		field.render(renderer, camera);
		expect(render).toHaveBeenCalledTimes(2);
		camera.position.x = 1;
		field.render(renderer, camera);
		expect(render).toHaveBeenCalledTimes(3);
		clock.mockRestore();
		field.dispose();
	});

	it('takes the colours of the look chosen', () => {
		const { field } = setup();
		const { uniforms } = field.mesh.material as ShaderMaterial;
		field.look = AGE_LOOKS[2];
		expect(uniforms.at.value).toEqual(AGE_LOOKS[2].stops.map(([at]) => at));
		expect(uniforms.level.value.toArray()).toEqual(AGE_LOOKS[2].level);
		field.dispose();
	});
});

describe('age looks', () => {
	it('stay faint and never white, through six colours in order', () => {
		for (const { stops, level } of AGE_LOOKS) {
			expect(Math.max(...level)).toBeLessThan(0.5);
			expect(level[1]).toBeLessThan(level[0]);
			expect(stops).toHaveLength(6);
			expect(stops[0][0]).toBe(0);
			expect(stops.map(([, hex]) => hex)).not.toContain('#ffffff');
			expect(stops[5][0]).toBe(1);
			expect(stops.every(([at], i) => i === 0 || at > stops[i - 1][0])).toBe(true);
		}
		expect(ageGradient(AGE_LOOKS[0])).toMatch(/^linear-gradient\(to left, #ffffff 3%, .*100%\)$/);
	});

	it('remembers the look picked', () => {
		const data = new Map<string, string>();
		const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value) };
		expect(readAgeLook(storage)).toBe(AGE_LOOKS[0]);
		writeAgeLook(storage, AGE_LOOKS[3]);
		expect(readAgeLook(storage)).toBe(AGE_LOOKS[3]);
		expect(readAgeLook(null)).toBe(AGE_LOOKS[0]);
	});
});
