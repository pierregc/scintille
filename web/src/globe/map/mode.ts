export const MAP = {
	/** Lowest camera height with the map, km. */
	floorKm: 40,
	/** The map replaces the imagery below this height. */
	inKm: 500,
	/** And gives it back above this one, so hovering at the switch does not flicker. */
	outKm: 525,
	/** MapLibre loads the first time the camera comes this close. */
	loadKm: 3000,
	fadeMs: 700,
};

export type MapMode = 'tiles' | 'grid';

/**
 * Map mode from `?map=`: on by default, off with `0`. Development needs `?map=1`, so the fixtures stay offline;
 * `grid` draws a grid without a tile host, in development and PR previews only.
 */
export function mapMode(query: string | null, { dev, preview }: { dev: boolean; preview: boolean }): MapMode | null {
	if (query === '0' || (dev && query === null)) return null;
	return query === 'grid' && (dev || preview) ? 'grid' : 'tiles';
}

/** Whether the camera is low enough for the map, given whether the map shows now. */
export function inMapRange(altitudeKm: number, shown: boolean): boolean {
	return altitudeKm < (shown ? MAP.outKm : MAP.inKm);
}
