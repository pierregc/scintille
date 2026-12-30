import { type Camera, Vector3 } from 'three';

const EARTH_RADIUS_KM = 6371;
const DEG = Math.PI / 180;

/** Ground around a point, degrees and km. */
export interface ViewArea {
	lat: number;
	lon: number;
	radiusKm: number;
}

/** Whether a point is within the area's radius, along the ground. */
export function inArea(area: ViewArea, lat: number, lon: number): boolean {
	const dLat = Math.sin(((lat - area.lat) * DEG) / 2);
	const dLon = Math.sin(((lon - area.lon) * DEG) / 2);
	const h = dLat * dLat + Math.cos(area.lat * DEG) * Math.cos(lat * DEG) * dLon * dLon;
	return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h))) <= area.radiusKm;
}

const CORNERS = [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const;
const eye = new Vector3();
const ray = new Vector3();
const centre = new Vector3();

/** Farthest ground on screen from the point at `lat`, `lon`, km: a corner of the view, or the horizon past the limb. */
export function groundReachKm(camera: Camera, radius: number, lat: number, lon: number): number {
	camera.getWorldPosition(eye);
	centre.set(Math.cos(lat * DEG) * Math.cos(lon * DEG), Math.sin(lat * DEG), -Math.cos(lat * DEG) * Math.sin(lon * DEG));
	const horizon = Math.acos(Math.min(1, radius / eye.length())) + eye.angleTo(centre);
	let reach = 0;
	for (const [x, y] of CORNERS) {
		ray.set(x, y, 0.5).unproject(camera).sub(eye).normalize();
		const b = ray.dot(eye);
		const d = b * b - eye.lengthSq() + radius * radius;
		if (d < 0 || b > 0) return horizon * EARTH_RADIUS_KM;
		reach = Math.max(reach, ray.multiplyScalar(-b - Math.sqrt(d)).add(eye).angleTo(centre));
	}
	return Math.min(reach, horizon) * EARTH_RADIUS_KM;
}
