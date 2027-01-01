import { type CameraView, FLIGHT } from '../flight';
import { MAP } from '../map/mode';

export interface ReplayLocation {
	slug: string;
	time?: number;
	speed: number;
	paused: boolean;
	view?: CameraView;
}

const KEYS = ['storm', 'time', 'speed', 'paused', 'view'];
const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

function parseView(url: URL): CameraView | undefined {
	const fields = url.searchParams.get('view')?.split(',');
	if (!fields || (fields.length !== 4 && fields.length !== 5) || !fields.every((field) => field.trim() !== '' && Number.isFinite(Number(field)))) return undefined;
	const [lat, lon, altitude, tilt, heading] = fields.map(Number);
	if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return undefined;
	const view: CameraView = { lat, lon, altitude: clamp(altitude, 20, 200_000), tilt: clamp(tilt, 0, FLIGHT.maxTiltDeg + FLIGHT.maxGazeDeg) };
	if (heading !== undefined) view.heading = ((heading % 360) + 360) % 360;
	return view;
}

function parseTime(url: URL): number | undefined {
	const stamp = url.searchParams.get('time') ?? '';
	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(stamp)) return undefined;
	const time = Date.parse(stamp);
	return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === stamp.slice(0, 19) ? time : undefined;
}

function parsePlayback(url: URL): Pick<ReplayLocation, 'speed' | 'paused'> {
	const speed = Number(url.searchParams.get('speed') ?? 60);
	return { speed: Number.isFinite(speed) && speed > 0 && speed <= 3600 ? speed : 60, paused: url.searchParams.get('paused') === '1' };
}

/** Highest start of a view meant for the map, on a narrow screen. */
const MAP_TOP_KM = MAP.inKm - 20;

/** View of a link without a storm. Its altitude fits a square screen; a narrower one starts higher to show as much, but never leaves the map. */
export function parseLiveView(url: URL, aspect: number): CameraView | undefined {
	const view = url.searchParams.has('storm') ? undefined : parseView(url);
	if (!view) return undefined;
	const altitude = view.altitude / Math.min(1, aspect);
	return { ...view, altitude: view.altitude < MAP_TOP_KM ? Math.min(altitude, MAP_TOP_KM) : altitude };
}

export type PastLocation = Required<Pick<ReplayLocation, 'time' | 'speed' | 'paused'>>;

/** Past moment of a link without a storm. */
export function parsePast(url: URL): PastLocation | null {
	const time = url.searchParams.has('storm') ? undefined : parseTime(url);
	return time === undefined ? null : { time, ...parsePlayback(url) };
}

/** The address once the moment of a link is left: nothing of it stays. */
export function withoutPast(base: URL): URL {
	const url = new URL(base);
	if (url.searchParams.has('storm') || !url.searchParams.has('time')) return url;
	for (const key of KEYS) url.searchParams.delete(key);
	return url;
}

/** Invalid optional values use defaults; an invalid slug falls back to the current/live scene. */
export function parseReplayLocation(url: URL): ReplayLocation | null {
	const slug = url.searchParams.get('storm');
	if (!slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 256) return null;
	return { slug, time: parseTime(url), ...parsePlayback(url), view: parseView(url) };
}

/** Preserve quality/debug and unrelated query parameters; replay owns only its explicit keys. A live view stays until a storm opens. */
export function replayUrl(base: URL, state: ReplayLocation | null): URL {
	const url = new URL(base);
	if (!state && !url.searchParams.has('storm')) return url;
	for (const key of KEYS) url.searchParams.delete(key);
	if (!state) return url;
	url.searchParams.set('storm', state.slug);
	if (state.time !== undefined) url.searchParams.set('time', new Date(state.time).toISOString());
	url.searchParams.set('speed', String(state.speed));
	if (state.paused) url.searchParams.set('paused', '1');
	if (state.view) {
		const { lat, lon, altitude, tilt, heading = 0 } = state.view;
		const fields = [lat.toFixed(5), lon.toFixed(5), altitude.toFixed(3), tilt.toFixed(3)];
		if (Math.abs(((heading + 180) % 360) - 180) >= 5e-4) fields.push(heading.toFixed(3));
		url.searchParams.set('view', fields.join(','));
	}
	return url;
}
