import { type DataTexture, Matrix4, PerspectiveCamera, Vector3 } from 'three';
import { describe, expect, it, vi } from 'vitest';
import {
	columns,
	createCloudDetail,
	type DetailSource,
	detailSource,
	hasTile,
	heightSource,
	indexSlot,
	levelFor,
	NEUTRAL_RELIEF,
	sourceLevels,
	tileAt,
	viewPoints,
	wantedTiles,
} from './detail';

const MANIFEST = 'https://data.example/live/clouds/manifest.json';
const FINE_BYTES = (64 * 32) / 8;
const SLOTS = 128 + 512 + 2048;

/** A pack holding three bytes for every listed tile, then for every listed storm tile behind its own index. */
function pack(keys: { z: number; x: number; y: number }[], storm: [number, number][] = []): Uint8Array<ArrayBuffer> {
	const stormSlots = storm.map(([x, y]) => y * columns(6) + x).sort((a, b) => a - b);
	const head = (SLOTS + stormSlots.length) * 8;
	const index = new Uint32Array((SLOTS + stormSlots.length) * 2);
	const body: number[] = [];
	for (const key of keys) {
		const slot = indexSlot([3, 4, 5], key);
		index[2 * slot] = head + body.length;
		index[2 * slot + 1] = 3;
		body.push(key.z, key.y, key.x);
	}
	for (const [rank, slot] of stormSlots.entries()) {
		index[2 * (SLOTS + rank)] = head + body.length;
		index[2 * (SLOTS + rank) + 1] = 3;
		body.push(6, slot >> 7, slot & 127);
	}
	const out = new Uint8Array(head + body.length);
	out.set(new Uint8Array(index.buffer));
	out.set(body, head);
	return out;
}

/** The storm block of a pack without heights, listing level 6 tiles. */
function stormRef(tiles: [number, number][]) {
	const slots = new Uint16Array(tiles.map(([x, y]) => y * columns(6) + x).sort((a, b) => a - b));
	return { level: 6, slots: btoa(String.fromCharCode(...new Uint8Array(slots.buffer))), index_offset: SLOTS * 8, index_bytes: tiles.length * 8 };
}

/** Serves byte ranges of `data`, as the data domain does. */
function rangeFetch(data: Uint8Array<ArrayBuffer>) {
	return vi.fn<typeof fetch>(async (_url, init) => {
		const range = new Headers(init?.headers).get('Range') ?? '';
		const [, start, end] = /bytes=(\d+)-(\d+)/.exec(range) ?? [];
		if (start === undefined) return new Response(data);
		return new Response(data.slice(Number(start), Number(end) + 1), { status: 206 });
	});
}

function bitmap(tiles: [number, number][] = []): string {
	const bits = new Uint8Array(FINE_BYTES);
	for (const [x, y] of tiles) {
		const i = y * columns(5) + x;
		bits[i >> 3] |= 1 << (i & 7);
	}
	return btoa(String.fromCharCode(...bits));
}

function ref(overrides: Record<string, unknown> = {}) {
	return {
		path: '../../archive/clouds/detail/2026/10/18/f.tiles',
		tile_size: 640,
		border: 2,
		levels: [3, 4, 5],
		max_latitude: 72.7,
		fine: bitmap([[32, 9]]),
		size_bytes: 1,
		index_bytes: SLOTS * 8,
		...overrides,
	};
}

function source(fine: [number, number][] = [[32, 9]]): DetailSource {
	const parsed = detailSource(ref({ fine: bitmap(fine) }), MANIFEST);
	if (!parsed) throw new Error('invalid test detail');
	return parsed;
}

describe('detailSource', () => {
	it('resolves the tile pack against the manifest', () => {
		expect(source().url).toBe('https://data.example/archive/clouds/detail/2026/10/18/f.tiles');
	});

	it('ignores detail the client cannot use', () => {
		expect(detailSource(undefined, MANIFEST)).toBeNull();
		expect(detailSource(ref({ tile_size: 512 }), MANIFEST)).toBeNull();
		expect(detailSource(ref({ levels: [4, 5] }), MANIFEST)).toBeNull();
		expect(detailSource(ref({ path: 'detail/tile.webp' }), MANIFEST)).toBeNull();
		expect(detailSource(ref({ index_bytes: 8 }), MANIFEST)).toBeNull();
		expect(detailSource(ref({ fine: btoa('short') }), MANIFEST)).toBeNull();
		expect(detailSource(ref({ fine: '%%%' }), MANIFEST)).toBeNull();
	});
});

describe('relief index', () => {
	const storm = stormRef([[3, 4], [5, 6]]);

	it('covers the dense tiles, then the storm tiles', () => {
		const relief = { index_offset: (SLOTS + 2) * 8, index_bytes: (SLOTS + 2) * 8 };
		expect(detailSource(ref({ storm, relief }), MANIFEST)?.relief).toEqual({ indexOffset: relief.index_offset, indexBytes: relief.index_bytes });
	});

	it('is ignored when it does not match the pack', () => {
		expect(source().relief).toBeNull();
		expect(detailSource(ref({ storm, relief: { index_offset: SLOTS * 8, index_bytes: SLOTS * 8 } }), MANIFEST)?.relief).toBeNull();
		expect(detailSource(ref({ relief: { index_offset: 8, index_bytes: SLOTS * 8 } }), MANIFEST)?.relief).toBeNull();
	});
});

describe('heightSource', () => {
	const height = { levels: [3, 4], max_km: 20, index_offset: SLOTS * 8, index_bytes: (128 + 512) * 8 };

	it('reads the height index after the opacity index of the same pack', () => {
		const s = detailSource(ref({ height }), MANIFEST);
		const h = s?.heights;
		expect(h?.url).toBe(s?.url);
		expect(h?.levels).toEqual([3, 4]);
		expect(h?.indexOffset).toBe(SLOTS * 8);
		expect(h?.indexBytes).toBe(5120);
		expect(h && hasTile(h, { z: 4, x: 31, y: 1 })).toBe(true);
		expect(h && hasTile(h, { z: 5, x: 32, y: 9 })).toBe(false);
	});

	it('ignores heights that do not match the contract', () => {
		expect(source().heights).toBeNull();
		expect(detailSource(ref({ height: { ...height, index_offset: 8 } }), MANIFEST)?.heights).toBeNull();
		expect(detailSource(ref({ height: { ...height, max_km: 16 } }), MANIFEST)?.heights).toBeNull();
		expect(detailSource(ref({ height: { ...height, levels: [4] } }), MANIFEST)?.heights).toBeNull();
	});

	it('keeps only the level 4 heights a storm pack kept', () => {
		const bits = new Uint8Array((128 + 512) / 8);
		const slot = 128 + 7 * columns(4) + 17;
		bits[slot >> 3] |= 1 << (slot & 7);
		const s = detailSource(ref({ coarse: btoa(String.fromCharCode(...bits)), height }), MANIFEST);
		const h = s && heightSource(height, s);
		expect(h && hasTile(h, { z: 4, x: 17, y: 7 })).toBe(true);
		expect(h && hasTile(h, { z: 4, x: 18, y: 7 })).toBe(false);
		expect(h && hasTile(h, { z: 3, x: 8, y: 3 })).toBe(false);
	});
});

describe('stormTiles', () => {
	it('ranks the storm tiles of a pack in slot order, past the dense levels', () => {
		const s = detailSource(ref({ storm: stormRef([[65, 32], [64, 32]]) }), MANIFEST);
		expect(s?.storm?.ranks.get(32 * 128 + 64)).toBe(0);
		expect(s?.storm?.ranks.get(32 * 128 + 65)).toBe(1);
		expect(s && sourceLevels(s)).toEqual([3, 4, 5, 6]);
		expect(sourceLevels(source())).toEqual([3, 4, 5]);
	});

	it('ignores a storm block that does not match the contract, keeping the rest', () => {
		const one = stormRef([[64, 32]]);
		for (const storm of [
			{ ...one, level: 7 },
			{ ...one, index_bytes: 16 },
			{ ...one, index_offset: 8 },
			{ ...one, slots: btoa(String.fromCharCode(1, 0, 0, 0)), index_bytes: 16 },
			{ ...one, slots: '%%%' },
		]) {
			const s = detailSource(ref({ storm }), MANIFEST);
			expect(s).not.toBeNull();
			expect(s?.storm).toBeNull();
		}
	});

	it('serves level 6 near the floor, only where a storm tile is listed', () => {
		const s = detailSource(ref({ fine: bitmap([[32, 16]]), storm: stormRef([[64, 32]]) }), MANIFEST);
		if (!s) throw new Error('invalid test detail');
		expect(hasTile(s, { z: 6, x: 64, y: 32 })).toBe(true);
		expect(hasTile(s, { z: 6, x: 65, y: 32 })).toBe(false);
		expect(levelFor(s, 0.51)).toBe(5);
		expect(levelFor(s, 0.23)).toBe(6);
		expect(levelFor(source(), 0.23)).toBe(5);
		expect(wantedTiles(s, [{ lat: -0.5, lon: 0.5, kmPerPx: 0.23, offCentre: 0 }]).map((k) => k.z)).toEqual([3, 4, 5, 6]);
		expect(wantedTiles(s, [{ lat: -0.5, lon: 3.5, kmPerPx: 0.23, offCentre: 0 }]).map((k) => k.z)).toEqual([3, 4, 5]);
	});
});

describe('hasTile', () => {
	it('lists coarse levels within the data latitudes and the finest from its bitmap', () => {
		const s = source();
		expect(hasTile(s, { z: 3, x: 0, y: 0 })).toBe(true);
		expect(hasTile(s, { z: 4, x: 0, y: 0 })).toBe(false);
		expect(hasTile(s, { z: 4, x: 31, y: 1 })).toBe(true);
		expect(hasTile(s, { z: 5, x: 32, y: 9 })).toBe(true);
		expect(hasTile(s, { z: 5, x: 33, y: 9 })).toBe(false);
		expect(hasTile(s, { z: 3, x: 16, y: 0 })).toBe(false);
	});

	it('lists only the coarse tiles a partial pack keeps', () => {
		const bits = new Uint8Array((128 + 512) / 8);
		const slot = 128 + 7 * columns(4) + 17;
		bits[slot >> 3] |= 1 << (slot & 7);
		const s = detailSource(ref({ coarse: btoa(String.fromCharCode(...bits)) }), MANIFEST);
		if (!s) throw new Error('invalid test detail');
		expect(hasTile(s, { z: 4, x: 17, y: 7 })).toBe(true);
		expect(hasTile(s, { z: 4, x: 18, y: 7 })).toBe(false);
		expect(hasTile(s, { z: 3, x: 8, y: 3 })).toBe(false);
		expect(hasTile(s, { z: 5, x: 32, y: 9 })).toBe(true);
		expect(detailSource(ref({ coarse: btoa('short') }), MANIFEST)).toBeNull();
		expect(source().coarse).toBeNull();
	});
});

describe('levelFor', () => {
	it('keeps the global frame from afar and reaches the finest level near the floor', () => {
		const s = source();
		expect(levelFor(s, 11.7)).toBeNull();
		expect(levelFor(s, 3.5)).toBe(3);
		expect(levelFor(s, 1.2)).toBe(4);
		expect(levelFor(s, 0.51)).toBe(5);
		expect(levelFor(s, 0.23)).toBe(5);
	});

	it('keeps the coarsest level however far the view when asked, as heights have no global frame', () => {
		const s = source();
		expect(levelFor(s, 11.7, true)).toBe(3);
		expect(levelFor(s, 40, true)).toBe(3);
		expect(levelFor(s, 1.2, true)).toBe(4);
		expect(wantedTiles(s, [{ lat: 38.5, lon: 2.6, kmPerPx: 16, offCentre: 0 }])).toEqual([]);
		expect(wantedTiles(s, [{ lat: 38.5, lon: 2.6, kmPerPx: 16, offCentre: 0 }], false, true)).toEqual([{ z: 3, x: 8, y: 2 }]);
	});
});

describe('tileAt', () => {
	it('wraps longitudes and clamps the poles', () => {
		expect(tileAt(38.57, 2.62, 5)).toEqual({ z: 5, x: 32, y: 9 });
		expect(tileAt(0, 180, 3)).toEqual({ z: 3, x: 0, y: 4 });
		expect(tileAt(-90, -180, 3)).toEqual({ z: 3, x: 0, y: 7 });
	});
});

describe('wantedTiles', () => {
	it('loads coarse levels first, then the centre before the edges', () => {
		const s = source([[32, 9], [33, 9]]);
		const keys = wantedTiles(s, [
			{ lat: 38.5, lon: 8, kmPerPx: 0.23, offCentre: 0.9 },
			{ lat: 38.5, lon: 2.6, kmPerPx: 0.23, offCentre: 0 },
		]);
		expect(keys).toEqual([
			{ z: 3, x: 8, y: 2 },
			{ z: 4, x: 16, y: 4 },
			{ z: 5, x: 32, y: 9 },
			{ z: 5, x: 33, y: 9 },
		]);
	});

	it('skips tiles that were not published', () => {
		expect(wantedTiles(source([]), [{ lat: 38.5, lon: 2.6, kmPerPx: 0.23, offCentre: 0 }]).map((k) => k.z))
			.toEqual([3, 4]);
	});

	it('takes the finer heights a storm pack kept from afar, only when asked', () => {
		const height = { levels: [3, 4], max_km: 20, index_offset: SLOTS * 8, index_bytes: (128 + 512) * 8 };
		const bits = new Uint8Array((128 + 512) / 8);
		const slot = 128 + 7 * columns(4) + 17;
		bits[slot >> 3] |= 1 << (slot & 7);
		const storm = detailSource(ref({ coarse: btoa(String.fromCharCode(...bits)), height }), MANIFEST)?.heights;
		if (!storm) throw new Error('invalid test heights');
		const far = { lat: 5.6, lon: 15, kmPerPx: 3.5, offCentre: 0 };
		expect(wantedTiles(storm, [far])).toEqual([]);
		expect(wantedTiles(storm, [far], true)).toEqual([{ z: 4, x: 17, y: 7 }]);
		expect(wantedTiles(source(), [{ lat: 38.5, lon: 2.6, kmPerPx: 3.5, offCentre: 0 }], true)).toEqual([{ z: 3, x: 8, y: 2 }]);
	});
});

describe('viewPoints', () => {
	it('measures about 0.23 km per CSS pixel at the 400 km floor', () => {
		const camera = new PerspectiveCamera(35, 16 / 9, 0.001, 10);
		camera.position.set(1 + 400 / 6371, 0, 0);
		camera.lookAt(new Vector3(0, 0, 0));
		camera.updateMatrixWorld();
		const points = viewPoints(camera, new Matrix4(), 1 + 10 / 6371, 1080);
		const centre = points.reduce((a, b) => (a.offCentre < b.offCentre ? a : b));
		expect(centre.kmPerPx).toBeCloseTo(0.228, 2);
		expect(centre.lat).toBeCloseTo(0, 5);
		expect(centre.lon).toBeCloseTo(0, 5);
	});
});

describe('createCloudDetail', () => {
	const camera = new PerspectiveCamera(35, 16 / 9, 0.001, 10);
	camera.position.set(1 + 400 / 6371, 0, 0);
	camera.lookAt(new Vector3(0, 0, 0));
	camera.updateMatrixWorld();

	const tilesUnderView = [5, 4, 3].flatMap((z) => [
		{ z, x: 32 >> (5 - z), y: 16 >> (5 - z) },
		{ z, x: 31 >> (5 - z), y: 16 >> (5 - z) },
		{ z, x: 32 >> (5 - z), y: 15 >> (5 - z) },
		{ z, x: 31 >> (5 - z), y: 15 >> (5 - z) },
	]);

	function setup(slots = 24, served = pack(tilesUnderView)) {
		const renderer = { copyTextureToTexture: vi.fn(), initTexture: vi.fn() };
		const fetchTile = rangeFetch(served);
		const decode = vi.fn(async (_: Blob, size: number) => new Uint8Array(size * size));
		const detail = createCloudDetail(renderer, { slots, fetch: fetchTile, decode, fadeMs: 0 });
		return { renderer, fetchTile, detail };
	}

	const view = (frames: [DetailSource | null, DetailSource | null]) => ({
		camera,
		inverseWorld: new Matrix4(),
		shellRadius: 1 + 10 / 6371,
		kmPerUnit: 6371,
		heightPx: 1080,
		frames,
		now: 0,
	});

	it('loads the tiles under the view into slots and points the pages at them', async () => {
		const { renderer, fetchTile, detail } = setup();
		const s = source([[32, 16], [31, 16], [32, 15], [31, 15]]);
		for (let i = 0; i < 3; i++) {
			detail.update(view([s, s]));
			await detail.idle();
		}
		detail.update(view([s, s]));
		const ranges = fetchTile.mock.calls.map(([, init]) => new Headers(init?.headers).get('Range'));
		expect(ranges[0]).toBe(`bytes=0-${SLOTS * 8 - 1}`);
		expect(ranges.filter((r) => r === `bytes=0-${SLOTS * 8 - 1}`)).toHaveLength(1);
		expect(ranges.length).toBeGreaterThan(8);
		expect(renderer.copyTextureToTexture).toHaveBeenCalled();
		const pages = (detail.uniforms.detailPagesA.value as DataTexture).image.data as Uint8Array;
		// Cells at the storm level: the level 5 tile (32, 16) starts at cell (64, 32).
		const cell = (32 * 128 + 64) * 2 * 4;
		expect(pages[cell + 1]).toBe(5);
		expect(pages[cell + 2]).toBe(255);
		expect(pages[cell + 5]).toBe(4);
		expect(detail.uniforms.detailOn.value).toBe(1);
		detail.dispose();
	});

	it('loads the storm tiles under the view from their own index, over the level 5 tile', async () => {
		const storm: [number, number][] = [[64, 32], [63, 32], [64, 31], [63, 31]];
		const { fetchTile, detail } = setup(24, pack(tilesUnderView, storm));
		const s = detailSource(ref({ fine: bitmap([[32, 16], [31, 16], [32, 15], [31, 15]]), storm: stormRef(storm) }), MANIFEST);
		if (!s) throw new Error('invalid test detail');
		for (let i = 0; i < 3; i++) {
			detail.update(view([s, s]));
			await detail.idle();
		}
		detail.update(view([s, s]));
		const ranges = fetchTile.mock.calls.map(([, init]) => new Headers(init?.headers).get('Range'));
		expect(ranges).toContain(`bytes=${SLOTS * 8}-${SLOTS * 8 + storm.length * 8 - 1}`);
		const pages = (detail.uniforms.detailPagesA.value as DataTexture).image.data as Uint8Array;
		const cell = (32 * 128 + 64) * 2 * 4;
		expect(pages[cell + 1]).toBe(6);
		expect(pages[cell + 5]).toBe(5);
		expect(detail.levelAt(-0.5, 0.5)).toBe(6);
		expect(detail.levelAt(-40, 100)).toBe(0);
		detail.dispose();
	});

	it('refuses a server that ignores byte ranges', async () => {
		const { renderer, detail } = setup();
		const s = source([[32, 16]]);
		const whole = vi.fn<typeof fetch>(async () => new Response(new Uint8Array(10)));
		const other = createCloudDetail(renderer, { fetch: whole, decode: async (_: Blob, n: number) => new Uint8Array(n * n) });
		other.update(view([s, s]));
		await other.idle();
		expect(renderer.copyTextureToTexture).not.toHaveBeenCalled();
		other.dispose();
		detail.dispose();
	});

	it('reads a height cache from its own index and names its uniforms by prefix', async () => {
		const heightSlots = 128 + 512;
		const keys = [4, 3].flatMap((z) => [{ z, x: 32 >> (5 - z), y: 16 >> (5 - z) }, { z, x: 31 >> (5 - z), y: 15 >> (5 - z) }]);
		const opacity = pack([]);
		const index = new Uint32Array(heightSlots * 2);
		const start = opacity.length + heightSlots * 8;
		keys.forEach((key, i) => {
			const slot = indexSlot([3, 4], key);
			index[2 * slot] = start + 3 * i;
			index[2 * slot + 1] = 3;
		});
		const served = new Uint8Array(start + 3 * keys.length);
		served.set(opacity);
		served.set(new Uint8Array(index.buffer), opacity.length);
		const renderer = { copyTextureToTexture: vi.fn(), initTexture: vi.fn() };
		const fetchTile = rangeFetch(served);
		const decode = vi.fn(async (_: Blob, size: number) => new Uint8Array(size * size));
		const heights = createCloudDetail(renderer, { levels: [3, 4], prefix: 'height', slots: 8, fetch: fetchTile, decode, fadeMs: 0 });
		const s = detailSource(ref({ height: { levels: [3, 4], max_km: 20, index_offset: SLOTS * 8, index_bytes: heightSlots * 8 } }), MANIFEST)?.heights ?? null;
		for (let i = 0; i < 3; i++) {
			heights.update(view([s, s]));
			await heights.idle();
		}
		const ranges = fetchTile.mock.calls.map(([, init]) => new Headers(init?.headers).get('Range'));
		expect(ranges[0]).toBe(`bytes=${SLOTS * 8}-${SLOTS * 8 + heightSlots * 8 - 1}`);
		expect(renderer.copyTextureToTexture).toHaveBeenCalled();
		expect(heights.uniforms.heightOn.value).toBe(1);
		expect(heights.uniforms.detailOn).toBeUndefined();
		heights.dispose();
	});

	it('reads the relief light of a tile in the same range as its opacity', async () => {
		const storm: [number, number][] = [[64, 32]];
		const plain = pack(tilesUnderView, storm);
		const before = new Uint32Array(plain.slice(0, (SLOTS + 1) * 8).buffer);
		const head = (SLOTS + 1) * 16;
		const index = new Uint32Array((SLOTS + 1) * 4);
		const body: number[] = [];
		for (let slot = 0; slot <= SLOTS; slot++) {
			const [offset, length] = [before[2 * slot], before[2 * slot + 1]];
			if (!length) continue;
			index.set([head + body.length, length], 2 * slot);
			body.push(...plain.slice(offset, offset + length));
			// The coarsest tiles have no light.
			if (slot < 128) continue;
			index.set([head + body.length, 2], 2 * (SLOTS + 1 + slot));
			body.push(200, 0);
		}
		const served = new Uint8Array(head + body.length);
		served.set(new Uint8Array(index.buffer));
		served.set(body, head);
		const s = detailSource(ref({
			fine: bitmap([[32, 16], [31, 16], [32, 15], [31, 15]]), storm: stormRef(storm),
			relief: { index_offset: (SLOTS + 1) * 8, index_bytes: (SLOTS + 1) * 8 },
		}), MANIFEST);
		const renderer = { copyTextureToTexture: vi.fn(), initTexture: vi.fn() };
		const fetchTile = rangeFetch(served);
		const decode = async (blob: Blob, size: number) => new Uint8Array(size * size).fill(new Uint8Array(await blob.arrayBuffer())[0]);
		const detail = createCloudDetail(renderer, { slots: 24, relief: true, fetch: fetchTile, decode, fadeMs: 0 });
		for (let i = 0; i < 3; i++) {
			detail.update(view([s, s]));
			await detail.idle();
		}
		const lengths = fetchTile.mock.calls.map(([, init]) => {
			const [, start, end] = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get('Range') ?? '') ?? [];
			return Number(end) - Number(start) + 1;
		});
		const tiles = renderer.copyTextureToTexture.mock.calls.map(([layer]) => [...((layer as DataTexture).image.data as Uint8Array).slice(0, 2)]);
		expect(lengths.filter((n) => n < 8)).toHaveLength(tiles.length);
		expect(lengths).toContain(5);
		expect(tiles).toContainEqual([6, 200]);
		expect(tiles).toContainEqual([5, 200]);
		for (const [level, light] of tiles) expect(light).toBe(level === 3 ? NEUTRAL_RELIEF : 200);
		detail.dispose();
	});

	it('shows nothing for frames without detail', () => {
		const { fetchTile, detail } = setup();
		detail.update(view([null, null]));
		expect(fetchTile).not.toHaveBeenCalled();
		expect(detail.uniforms.detailOn.value).toBe(0);
		detail.dispose();
	});

	it('reuses the least recently used slot once the array is full', async () => {
		const { renderer, detail } = setup(6);
		const a = source([[32, 16]]);
		detail.update(view([a, a]));
		await detail.idle();
		const b = detailSource({ ...ref({ fine: bitmap([[32, 16]]) }), path: 'other.tiles' }, MANIFEST);
		detail.update(view([b, b]));
		await detail.idle();
		const layers = renderer.copyTextureToTexture.mock.calls.map(([, , , position]) => (position as Vector3).z);
		expect(Math.max(...layers)).toBeLessThan(6);
		expect(layers.length).toBeGreaterThan(3);
		detail.dispose();
	});
});
