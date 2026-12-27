import {
	type Camera,
	DataArrayTexture,
	DataTexture,
	LinearFilter,
	type Matrix4,
	NearestFilter,
	RedFormat,
	RGBAFormat,
	RGFormat,
	UnsignedByteType,
	Vector2,
	Vector3,
	type WebGLRenderer,
} from 'three';
import { CLOUD_ARCHIVE_RULES as RULES } from '../../contract/cloud-archive';
import { boundedBody } from './response';

const EARTH_RADIUS_KM = 6371;
const DEG = Math.PI / 180;

/** Finer tiles of one frame, as published next to its global texture (ADR 0023). */
export interface CloudDetailRef {
	path: string;
	tile_size: number;
	border: number;
	levels: number[];
	max_latitude: number;
	fine: string;
	/** Tiles of the other levels in index order, when the pack keeps only some of them. */
	coarse?: string | null;
	index_bytes: number;
	/** Cloud-top height tiles in the same pack (ADR 0028). */
	height?: CloudHeightRef | null;
	/** Finer daytime tiles under strong storms, behind a sparse index (ADR 0037). */
	storm?: CloudStormRef | null;
	/** Relief light of every tile, right after its opacity in the pack (ADR 0044). */
	relief?: { index_offset: number; index_bytes: number } | null;
}

export interface CloudStormRef {
	level: number;
	/** Base64 of the tiles' slots in their level (row-major from the north-west), little-endian uint16, ascending. */
	slots: string;
	index_offset: number;
	index_bytes: number;
}

/** A pack's sparse level: rank of each present tile in its index of (offset, length) pairs. */
export interface StormTiles {
	level: number;
	ranks: ReadonlyMap<number, number>;
	indexOffset: number;
	indexBytes: number;
}

export interface CloudHeightRef {
	levels: number[];
	max_km: number;
	index_offset: number;
	index_bytes: number;
	reference?: string;
}

export interface DetailSource {
	/** Absolute URL of the frame's tile pack: an index of (offset, length) pairs, then the tiles. */
	url: string;
	tileSize: number;
	border: number;
	levels: readonly number[];
	maxLatitude: number;
	/** Finest level tiles present, one bit each, row-major from the north-west; null when all within ±maxLatitude. */
	fine: Uint8Array | null;
	/** Other levels' tiles present, one bit each in index order; null when all within ±maxLatitude. */
	coarse: Uint8Array | null;
	/** Where the index of `levels` starts in the pack, and its length in bytes. */
	indexOffset: number;
	indexBytes: number;
	/** Cloud-top heights in km above sea level, as tiles of the same pack (ADR 0028). */
	heights?: DetailSource | null;
	/** Finer tiles under strong storms, past the dense levels. */
	storm?: StormTiles | null;
	/** Index of the relief light: a pair per slot of `levels`, then one per storm tile. */
	relief?: { indexOffset: number; indexBytes: number } | null;
}

export interface TileKey {
	z: number;
	x: number;
	y: number;
}

/** Checks a manifest's detail block against the shared contract; null when absent or unusable. */
export function detailSource(ref: unknown, manifestUrl: string): DetailSource | null {
	if (typeof ref !== 'object' || ref === null) return null;
	const r = ref as Partial<CloudDetailRef>;
	const levels = RULES.detail_levels;
	if (typeof r.path !== 'string' || !r.path.endsWith('.tiles') ||
		r.tile_size !== RULES.detail_tile_size || r.border !== RULES.detail_border ||
		!Array.isArray(r.levels) || r.levels.join() !== levels.join() ||
		typeof r.max_latitude !== 'number' ||
		r.index_bytes !== indexSlots(levels) * 8) return null;
	const finest = levels[levels.length - 1];
	const fine = bits(r.fine, columns(finest) * rows(finest));
	const coarse = r.coarse == null ? null : bits(r.coarse, indexSlots(levels.slice(0, -1)));
	if (!fine || coarse === undefined) return null;
	const url = new URL(r.path, manifestUrl).href;
	const indexBytes = indexSlots(levels) * 8;
	const source: DetailSource = {
		url, tileSize: r.tile_size, border: r.border, levels, maxLatitude: r.max_latitude, fine, coarse, indexOffset: 0, indexBytes,
	};
	source.heights = heightSource(r.height, source);
	source.storm = stormTiles(r.storm, source);
	source.relief = reliefIndex(r.relief, source);
	return source;
}

function reliefIndex(ref: unknown, source: DetailSource): DetailSource['relief'] {
	if (typeof ref !== 'object' || ref === null) return null;
	const { index_offset: indexOffset, index_bytes: indexBytes } = ref as NonNullable<CloudDetailRef['relief']>;
	const expected = source.indexBytes + (source.storm?.ranks.size ?? 0) * 8;
	if (typeof indexOffset !== 'number' || indexOffset < source.indexBytes || indexBytes !== expected) return null;
	return { indexOffset, indexBytes };
}

/** The sparse storm level of a pack; null when absent or not matching the contract. */
export function stormTiles(ref: unknown, opacity: DetailSource): StormTiles | null {
	if (typeof ref !== 'object' || ref === null) return null;
	const s = ref as Partial<CloudStormRef>;
	const level = RULES.detail_storm_level;
	if (s.level !== level || typeof s.slots !== 'string' || typeof s.index_offset !== 'number' ||
		typeof s.index_bytes !== 'number' || s.index_offset < opacity.indexBytes) return null;
	let raw: Uint8Array;
	try {
		raw = Uint8Array.from(atob(s.slots), (c) => c.charCodeAt(0));
	} catch { return null; }
	if (raw.length % 2 !== 0 || s.index_bytes !== (raw.length / 2) * 8) return null;
	const ranks = new Map<number, number>();
	const total = columns(level) * rows(level);
	let last = -1;
	for (let i = 0; i < raw.length / 2; i++) {
		const slot = raw[2 * i] | (raw[2 * i + 1] << 8);
		if (slot <= last || slot >= total) return null;
		ranks.set(slot, i);
		last = slot;
	}
	return { level, ranks, indexOffset: s.index_offset, indexBytes: s.index_bytes };
}

/** Every level a source can serve, coarsest first: its dense levels, then its storm level. */
export const sourceLevels = (source: DetailSource): readonly number[] =>
	source.storm ? [...source.levels, source.storm.level] : source.levels;

/** The height tiles of a pack as their own source; null when the pack has none or they do not match the contract. */
export function heightSource(ref: unknown, opacity: DetailSource): DetailSource | null {
	if (typeof ref !== 'object' || ref === null) return null;
	const h = ref as Partial<CloudHeightRef>;
	const levels = RULES.detail_height_levels;
	if (!Array.isArray(h.levels) || h.levels.join() !== levels.join() || h.max_km !== RULES.detail_height_max_km ||
		h.index_offset !== opacity.indexOffset + opacity.indexBytes || h.index_bytes !== indexSlots(levels) * 8) return null;
	const finest = levels[levels.length - 1];
	let fine: Uint8Array | null = null;
	let coarse: Uint8Array | null = null;
	if (opacity.coarse) {
		// A storm pack keeps heights under the same finest height level tiles as its opacity.
		fine = new Uint8Array(Math.ceil((columns(finest) * rows(finest)) / 8));
		const before = indexSlots(opacity.levels.filter((z) => z < finest));
		for (let i = 0; i < columns(finest) * rows(finest); i++) {
			if (bitSet(opacity.coarse, before + i)) fine[i >> 3] |= 1 << (i & 7);
		}
		coarse = new Uint8Array(Math.ceil(indexSlots(levels.slice(0, -1)) / 8));
	}
	return { ...opacity, levels, fine, coarse, indexOffset: h.index_offset, indexBytes: h.index_bytes, heights: null, storm: null, relief: null };
}

/** A base64 bitmap of `count` bits; undefined when malformed. */
function bits(encoded: unknown, count: number): Uint8Array | undefined {
	if (typeof encoded !== 'string') return undefined;
	try {
		const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
		return bytes.length === Math.ceil(count / 8) ? bytes : undefined;
	} catch { return undefined; }
}

const bitSet = (bitmap: Uint8Array, bit: number) => (bitmap[bit >> 3] & (1 << (bit & 7))) !== 0;

const indexSlots = (levels: readonly number[]) => levels.reduce((n, z) => n + rows(z) * columns(z), 0);

/** Position of a tile in a pack's index: levels in order, then rows, then columns. */
export function indexSlot(levels: readonly number[], { z, x, y }: TileKey): number {
	return indexSlots(levels.filter((level) => level < z)) + y * columns(z) + x;
}

export const columns = (z: number) => 2 ** (z + 1);
export const rows = (z: number) => 2 ** z;

/** Degrees covered by one texel of level `z`. */
export const texelDegrees = (z: number, tileSize: number) => 180 / (2 ** z * tileSize);

export function hasTile(source: DetailSource, { z, x, y }: TileKey): boolean {
	if (x < 0 || x >= columns(z) || y < 0 || y >= rows(z)) return false;
	if (source.storm && z === source.storm.level) return source.storm.ranks.has(y * columns(z) + x);
	const finest = source.levels[source.levels.length - 1];
	if (!source.levels.includes(z)) return false;
	if (z === finest && source.fine) return bitSet(source.fine, y * columns(z) + x);
	if (z !== finest && source.coarse) return bitSet(source.coarse, indexSlot(source.levels, { z, x, y }));
	const north = 90 - (y * 180) / 2 ** z;
	const south = north - 180 / 2 ** z;
	return south < source.maxLatitude && north > -source.maxLatitude;
}


/** Texel size (km, north-south) of the global frame texture. */
export const GLOBAL_TEXEL_KM = (360 / 4096) * DEG * EARTH_RADIUS_KM;
/** A level is fine enough once its texels cover at most this many CSS pixels. */
export const TEXEL_PX = 2;

/** Level to show where one CSS pixel covers `kmPerPx` km: null while the global texture is enough. */
export function levelFor(source: DetailSource, kmPerPx: number, coarsest = false): number | null {
	if (GLOBAL_TEXEL_KM <= TEXEL_PX * kmPerPx) return coarsest ? source.levels[0] : null;
	const levels = sourceLevels(source);
	for (const z of levels) {
		if (texelDegrees(z, source.tileSize) * DEG * EARTH_RADIUS_KM <= TEXEL_PX * kmPerPx) return z;
	}
	return levels[levels.length - 1];
}

export interface ViewPoint {
	lat: number;
	lon: number;
	/** Km covered by one CSS pixel there. */
	kmPerPx: number;
	/** 0 at the centre of the screen, 1 at its corners. */
	offCentre: number;
}

/**
 * Tiles to show for the sampled points of a view, each with its available ancestors, finest last
 * within a point and nearest the centre first: the order to load them in. With `finerFallback`, a
 * point no tile covers at its level takes the next finer level that has one (storm packs keep only
 * the finest heights).
 */
export function wantedTiles(source: DetailSource, points: readonly ViewPoint[], finerFallback = false, coarsest = false): TileKey[] {
	const scored = new Map<string, { key: TileKey; score: number }>();
	for (const point of points) {
		const level = levelFor(source, point.kmPerPx, coarsest);
		if (level === null) continue;
		let found = false;
		for (const z of sourceLevels(source)) {
			if (z > level && (found || !finerFallback)) break;
			const key = tileAt(point.lat, point.lon, z);
			if (!hasTile(source, key)) continue;
			found = true;
			const id = keyId(key);
			const score = z * 10 + point.offCentre;
			const known = scored.get(id);
			if (!known || score < known.score) scored.set(id, { key, score });
			if (z > level) break;
		}
	}
	return [...scored.values()].sort((a, b) => a.score - b.score).map((s) => s.key);
}

export function tileAt(lat: number, lon: number, z: number): TileKey {
	const x = Math.floor((((lon + 180) % 360) + 360) % 360 / 360 * columns(z));
	const y = Math.floor(((90 - lat) / 180) * rows(z));
	return { z, x: Math.min(x, columns(z) - 1), y: Math.min(Math.max(y, 0), rows(z) - 1) };
}

export const keyId = ({ z, x, y }: TileKey) => `${z}/${y}/${x}`;

const SAMPLES_X = 12;
const SAMPLES_Y = 8;
const ray = new Vector3();
const origin = new Vector3();
const hit = new Vector3();

/**
 * Points where rays through a grid of screen positions meet the cloud shell, in the shell's local
 * frame (`inverseWorld`), with the ground distance each CSS pixel covers there.
 */
export function viewPoints(camera: Camera & { fov: number }, inverseWorld: Matrix4, shellRadius: number,
	heightPx: number, kmPerUnit = EARTH_RADIUS_KM): ViewPoint[] {
	const points: ViewPoint[] = [];
	const pxAngle = (2 * Math.tan((camera.fov * DEG) / 2)) / heightPx;
	origin.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(inverseWorld);
	for (let j = 0; j <= SAMPLES_Y; j++) {
		for (let i = 0; i <= SAMPLES_X; i++) {
			const nx = (i / SAMPLES_X) * 2 - 1;
			const ny = (j / SAMPLES_Y) * 2 - 1;
			ray.set(nx, ny, 0.5).unproject(camera).applyMatrix4(inverseWorld).sub(origin).normalize();
			const distance = sphereHit(origin, ray, shellRadius);
			if (distance === null) continue;
			hit.copy(ray).multiplyScalar(distance).add(origin).normalize();
			points.push({
				lat: Math.asin(hit.y) / DEG,
				lon: Math.atan2(-hit.z, hit.x) / DEG,
				kmPerPx: distance * kmPerUnit * pxAngle,
				offCentre: Math.hypot(nx, ny) / Math.SQRT2,
			});
		}
	}
	return points;
}

function sphereHit(from: Vector3, direction: Vector3, radius: number): number | null {
	const b = from.dot(direction);
	const c = from.lengthSq() - radius * radius;
	const disc = b * b - c;
	if (disc < 0) return null;
	const t = -b - Math.sqrt(disc);
	return t > 0 ? t : null;
}

/** GPU side: a texture array of tiles, a page table per blended frame, and the loads behind them. */
export interface CloudDetail {
	readonly uniforms: Record<string, { value: unknown }>;
	/** Tiles to load and pages to show for the blended frames, from the camera. */
	update(view: DetailView): void;
	/** Resolves when no tile load is pending. */
	idle(): Promise<void>;
	/** Finest level shown at a point (degrees) in either blended frame; 0 where only the global texture is. */
	levelAt(latDeg: number, lonDeg: number): number;
	dispose(): void;
}

export interface DetailView {
	camera: Camera & { fov: number };
	/** Inverse world matrix of the cloud shell. */
	inverseWorld: Matrix4;
	shellRadius: number;
	/** Km per world unit. */
	kmPerUnit: number;
	heightPx: number;
	/** Detail of the two blended frames; null when a frame has none. */
	frames: readonly [DetailSource | null, DetailSource | null];
	/** Milliseconds, for fades. */
	now: number;
}

export interface CloudDetailOptions {
	/** Levels of the tiles, as in the sources it is given. */
	levels?: readonly number[];
	/** Prefix of the uniform names, so several caches can share a material. */
	prefix?: string;
	slots?: number;
	maxLoads?: number;
	fadeMs?: number;
	/** Where no tile covers a point at its level, load the next finer one instead (heights of storm packs). */
	finerFallback?: boolean;
	/** Keep loading the coarsest level however far the view, where the global texture has nothing to offer (heights). */
	coarsest?: boolean;
	/** Keep the relief light of each tile in a second channel (ADR 0044). */
	relief?: boolean;
	fetch?: typeof fetch;
	/** One byte per texel, rows from the north. */
	decode?: (blob: Blob, size: number) => Promise<Uint8Array>;
}

/** The red channel of a decoded tile image. */
export async function decodeTile(blob: Blob, size: number): Promise<Uint8Array> {
	const bitmap = await createImageBitmap(blob);
	try {
		const canvas = typeof OffscreenCanvas === 'function'
			? new OffscreenCanvas(size, size)
			: Object.assign(document.createElement('canvas'), { width: size, height: size });
		const context = canvas.getContext('2d', { willReadFrequently: true }) as
			OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
		if (!context) throw new Error('no 2d context');
		context.drawImage(bitmap, 0, 0);
		const rgba = context.getImageData(0, 0, size, size).data;
		const red = new Uint8Array(size * size);
		for (let i = 0; i < red.length; i++) red[i] = rgba[i * 4];
		return red;
	} finally {
		bitmap.close();
	}
}

/** Stored relief light that leaves the clouds unchanged. */
export const NEUTRAL_RELIEF = 128;

/** Two channels per texel: opacity, then relief light, neutral without one. */
export function withRelief(opacity: Uint8Array, light: Uint8Array | null): Uint8Array {
	const out = new Uint8Array(opacity.length * 2);
	for (let i = 0; i < opacity.length; i++) {
		out[2 * i] = opacity[i];
		out[2 * i + 1] = light ? light[i] : NEUTRAL_RELIEF;
	}
	return out;
}

interface Slot {
	id: string;
	key: TileKey;
	readyAt: number;
	usedAt: number;
}

/** Page texels per finest cell: the tile shown, then the one it fades in from. */
const PAGE_TEXELS = 2;

export function createCloudDetail(
	renderer: Pick<WebGLRenderer, 'copyTextureToTexture' | 'initTexture'>,
	{
		levels = [...RULES.detail_levels, RULES.detail_storm_level],
		prefix = 'detail',
		slots: slotCount = 48,
		maxLoads = 6,
		fadeMs = 400,
		finerFallback = false,
		coarsest = false,
		relief = false,
		fetch: fetchTile = (input, init) => fetch(input, init),
		decode = decodeTile,
	}: CloudDetailOptions = {},
): CloudDetail {
	const size = RULES.detail_tile_size + 2 * RULES.detail_border;
	const finest = levels[levels.length - 1];
	const format = relief ? RGFormat : RedFormat;
	const tiles = new DataArrayTexture(new Uint8Array(size * size * slotCount * (relief ? 2 : 1)), size, size, slotCount);
	tiles.format = format;
	tiles.type = UnsignedByteType;
	tiles.minFilter = LinearFilter;
	tiles.magFilter = LinearFilter;
	tiles.generateMipmaps = false;
	tiles.flipY = false;
	tiles.unpackAlignment = 1;
	tiles.needsUpdate = true;
	const pageData = [0, 1].map(() => new Uint8Array(columns(finest) * PAGE_TEXELS * rows(finest) * 4));
	const pages = pageData.map((data) => {
		const texture = new DataTexture(data, columns(finest) * PAGE_TEXELS, rows(finest), RGBAFormat, UnsignedByteType);
		texture.minFilter = NearestFilter;
		texture.magFilter = NearestFilter;
		texture.generateMipmaps = false;
		texture.needsUpdate = true;
		return texture;
	});
	const slots: (Slot | null)[] = Array.from({ length: slotCount }, () => null);
	const bySlot = new Map<string, number>();
	const loading = new Map<string, AbortController>();
	const failed = new Map<string, number>();
	let pending: Promise<void>[] = [];
	const fading = [true, true];
	let shown: [string, string] = ['', ''];
	let frames: readonly [DetailSource | null, DetailSource | null] = [null, null];
	let disposed = false;

	const on = { value: 0 };
	const uniforms: Record<string, { value: unknown }> = {
		[`${prefix}Tiles`]: { value: tiles },
		[`${prefix}PagesA`]: { value: pages[0] },
		[`${prefix}PagesB`]: { value: pages[1] },
		[`${prefix}Grid`]: { value: new Vector2(RULES.detail_tile_size, RULES.detail_border) },
		[`${prefix}Cells`]: { value: new Vector2(columns(finest), rows(finest)) },
		[`${prefix}On`]: on,
	};

	const tileId = (source: DetailSource, key: TileKey) => `${source.url}|${keyId(key)}`;
	const indexes = new Map<string, Promise<Uint32Array>>();

	/** Byte range of one request; a server that ignores ranges would send the whole pack. */
	const readRange = async (url: string, start: number, length: number, signal: AbortSignal) => {
		const response = await fetchTile(url, { signal, headers: { Range: `bytes=${start}-${start + length - 1}` } });
		if (response.status !== 206) {
			await response.body?.cancel();
			throw new Error(`cloud tiles ${response.status}`);
		}
		return boundedBody(response, Math.min(length, RULES.max_frame_bytes));
	};

	const indexOf = (url: string, offset: number, bytes: number): Promise<Uint32Array> => {
		const id = `${url}#${offset}`;
		let index = indexes.get(id);
		if (!index) {
			index = readRange(url, offset, bytes, new AbortController().signal)
				.then((data) => new Uint32Array(data.buffer, data.byteOffset, data.byteLength / 4));
			index.catch(() => indexes.delete(id));
			indexes.set(id, index);
			if (indexes.size > 8) indexes.delete(indexes.keys().next().value as string);
		}
		return index;
	};

	/** Offset and length of a tile in its pack: the dense index, or the sparse one of the storm level. */
	const entryOf = async (source: DetailSource, key: TileKey): Promise<[number, number]> => {
		const storm = source.storm;
		if (storm && key.z === storm.level) {
			const rank = storm.ranks.get(key.y * columns(key.z) + key.x);
			if (rank === undefined) return [0, 0];
			const index = await indexOf(source.url, storm.indexOffset, storm.indexBytes);
			return [index[2 * rank], index[2 * rank + 1]];
		}
		const index = await indexOf(source.url, source.indexOffset, source.indexBytes);
		const slot = indexSlot(source.levels, key);
		return [index[2 * slot], index[2 * slot + 1]];
	};

	const reliefEntryOf = async (source: DetailSource, key: TileKey): Promise<[number, number]> => {
		if (!relief || !source.relief) return [0, 0];
		const index = await indexOf(source.url, source.relief.indexOffset, source.relief.indexBytes);
		const slot = key.z === source.storm?.level
			? source.indexBytes / 8 + (source.storm.ranks.get(key.y * columns(key.z) + key.x) ?? 0)
			: indexSlot(source.levels, key);
		return [index[2 * slot], index[2 * slot + 1]];
	};

	const freeSlot = (keep: Set<string>): number => {
		let best = -1;
		for (let i = 0; i < slots.length; i++) {
			const slot = slots[i];
			if (!slot) return i;
			if (keep.has(slot.id)) continue;
			if (best < 0 || slot.usedAt < (slots[best]?.usedAt ?? Infinity)) best = i;
		}
		if (best >= 0) {
			const old = slots[best];
			if (old) bySlot.delete(old.id);
			slots[best] = null;
		}
		return best;
	};

	const load = (source: DetailSource, key: TileKey, keep: Set<string>, now: number) => {
		const id = tileId(source, key);
		const request = new AbortController();
		loading.set(id, request);
		const work = (async () => {
			try {
				const [[offset, length], [lightOffset, lightLength]] = await Promise.all([entryOf(source, key), reliefEntryOf(source, key)]);
				if (!length) throw new Error('cloud tile missing from its pack');
				const lit = lightLength > 0 && lightOffset === offset + length;
				const bytes = await readRange(source.url, offset, length + (lit ? lightLength : 0), request.signal);
				const read = (from: number, to: number) => decode(new Blob([bytes.slice(from, to)], { type: 'image/webp' }), size);
				const [opacity, light] = await Promise.all([read(0, length), lit ? read(length, length + lightLength) : null]);
				if (request.signal.aborted || disposed || opacity.length !== size * size) return;
				const texels = relief ? withRelief(opacity, light) : opacity;
				const free = freeSlot(keep);
				if (free < 0) return;
				const layer = new DataTexture(texels, size, size, format, UnsignedByteType);
				layer.unpackAlignment = 1;
				renderer.copyTextureToTexture(layer, tiles, null, new Vector3(0, 0, free));
				slots[free] = { id, key, readyAt: performance.now(), usedAt: now };
				bySlot.set(id, free);
				// The slot may have held a tile the pages still point to.
				refreshPages();
			} catch {
				if (!request.signal.aborted) failed.set(id, now + 30_000);
			} finally {
				loading.delete(id);
			}
		})();
		pending.push(work);
		void work.finally(() => { pending = pending.filter((p) => p !== work); });
	};

	// Each loaded tile of the frame, coarsest first, becomes the top of the cells it covers, the top
	// it covers their tile below: the two finest loaded levels of every cell.
	const writePages = (frame: 0 | 1, source: DetailSource | null, now: number): boolean => {
		const data = pageData[frame];
		data.fill(0);
		if (!source) return false;
		let stillFading = false;
		const cols = columns(finest);
		const prefix = `${source.url}|`;
		const shown = [...bySlot.values()]
			.filter((index) => slots[index]?.id.startsWith(prefix) && levels.includes(slots[index].key.z))
			.sort((a, b) => (slots[a]?.key.z ?? 0) - (slots[b]?.key.z ?? 0));
		for (const index of shown) {
			const slot = slots[index];
			if (!slot) continue;
			const { z, x, y } = slot.key;
			const shift = finest - z;
			const fade = Math.min(Math.max((now - slot.readyAt) / fadeMs, 0), 1);
			if (fade < 1) stillFading = true;
			for (let cy = y << shift; cy < (y + 1) << shift; cy++) {
				for (let cx = x << shift; cx < (x + 1) << shift; cx++) {
					const offset = (cy * cols + cx) * PAGE_TEXELS * 4;
					if (data[offset + 3] === 255) {
						data[offset + 4] = data[offset];
						data[offset + 5] = data[offset + 1];
						data[offset + 6] = 255;
						data[offset + 7] = 255;
					}
					data[offset] = index;
					data[offset + 1] = z;
					data[offset + 2] = Math.round(fade * 255);
					data[offset + 3] = 255;
				}
			}
		}
		return stillFading;
	};

	const refreshPages = () => {
		const now = performance.now();
		for (const frame of [0, 1] as const) {
			fading[frame] = writePages(frame, frames[frame], now);
			pages[frame].needsUpdate = true;
		}
	};

	return {
		uniforms,
		update(view) {
			if (disposed) return;
			if (tiles.image.data) {
				renderer.initTexture(tiles);
				// Allocated on the GPU; tiles arrive layer by layer, so the zeros need not stay in memory.
				tiles.image.data = null;
			}
			const now = performance.now();
			frames = view.frames;
			const points = viewPoints(view.camera, view.inverseWorld, view.shellRadius, view.heightPx, view.kmPerUnit);
			const keep = new Set<string>();
			const queue: [DetailSource, TileKey][] = [];
			for (const source of view.frames) {
				if (!source) continue;
				for (const key of wantedTiles(source, points, finerFallback, coarsest)) {
					if (keep.size >= slotCount - 4) break;
					const id = tileId(source, key);
					if (keep.has(id)) continue;
					keep.add(id);
					const index = bySlot.get(id);
					const slot = index === undefined ? null : slots[index];
					if (slot) slot.usedAt = now;
					else if (!loading.has(id) && (failed.get(id) ?? 0) <= now) queue.push([source, key]);
				}
			}
			for (const [id, request] of loading) if (!keep.has(id)) request.abort();
			for (const [source, key] of queue) {
				if (loading.size >= maxLoads) break;
				load(source, key, keep, now);
			}
			const ids: [string, string] = [view.frames[0]?.url ?? '', view.frames[1]?.url ?? ''];
			for (const frame of [0, 1] as const) {
				if (!fading[frame] && ids[frame] === shown[frame]) continue;
				fading[frame] = writePages(frame, view.frames[frame], performance.now());
				pages[frame].needsUpdate = true;
			}
			shown = ids;
			on.value = bySlot.size > 0 && (view.frames[0] || view.frames[1]) ? 1 : 0;
		},
		async idle() {
			while (pending.length > 0) await Promise.allSettled(pending);
		},
		levelAt(latDeg, lonDeg) {
			const { x, y } = tileAt(latDeg, lonDeg, finest);
			const offset = (y * columns(finest) + x) * PAGE_TEXELS * 4;
			return Math.max(...pageData.map((data) => (data[offset + 3] === 255 ? data[offset + 1] : 0)));
		},
		dispose() {
			disposed = true;
			for (const request of loading.values()) request.abort();
			tiles.dispose();
			for (const page of pages) page.dispose();
		},
	};
}
