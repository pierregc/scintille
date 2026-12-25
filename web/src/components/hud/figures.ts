import type { LiveManifest, StormHighlights, StormIndexPage } from '../../contract/types';
import { boundedBody } from '../../globe/clouds/response';
import { liveBaseUrl } from '../../globe/live';
import { CONTRACT_MAJOR } from '../../globe/live/decode';
import { STALE_AFTER_MS } from '../../globe/live/freshness';
import { fill, type Text } from '../../i18n/text';
import { CATALOG_LIMITS, parseCatalogPage, parseHighlights } from '../../globe/replay/catalog';
import { stormLabel } from './format';

const MANIFEST_BYTES = 512 * 1024;
const TIMEOUT_MS = 10_000;

export interface Figure {
	value: number;
	label: string;
}

/** Flashes of the last hour, or null once the feed is late. */
export function flashesFigure(manifest: LiveManifest, now: number, t: Text): Figure | null {
	if (Number(String(manifest.schema_version).split('.')[0]) !== CONTRACT_MAJOR) return null;
	if (!(now - Date.parse(manifest.generated_at) <= STALE_AFTER_MS)) return null;
	const value = manifest.chunks.reduce((sum, chunk) => sum + chunk.flash_count, 0);
	return value > 0 ? { value, label: t.figures.lastHour } : null;
}

/** The highlighted storm with the most flashes; highlights go back 7 days at most. */
export function biggestStormFigure({ highlights, published_at }: StormHighlights, now: number, t: Text): Figure | null {
	if (!highlights.length || now - Date.parse(published_at) > CATALOG_LIMITS.staleMs) return null;
	const { storm } = highlights.reduce((best, item) => (item.storm.flashes > best.storm.flashes ? item : best));
	return { value: storm.flashes, label: fill(t.figures.biggest, { storm: stormLabel(storm, t) }) };
}

export function followedFigure({ total_storms }: StormIndexPage, t: Text): Figure | null {
	return total_storms > 0 ? { value: total_storms, label: t.figures.followed } : null;
}

/** The figures whose file could be read, in display order. */
export async function loadFigures(t: Text, baseUrl = liveBaseUrl(), now = Date.now(), fetchFn: typeof fetch = fetch): Promise<Figure[]> {
	const read = async (path: string, maxBytes: number): Promise<unknown> => {
		const response = await fetchFn(new URL(path, baseUrl), { signal: AbortSignal.timeout(TIMEOUT_MS) });
		if (!response.ok) throw new Error(`${path} HTTP ${response.status}`);
		return JSON.parse(new TextDecoder().decode(await boundedBody(response, maxBytes)));
	};
	const results = await Promise.allSettled([
		read('live/manifest.json', MANIFEST_BYTES).then((value) => flashesFigure(value as LiveManifest, now, t)),
		read('storms/highlights.json', CATALOG_LIMITS.highlightBytes).then((value) => biggestStormFigure(parseHighlights(value), now, t)),
		read('storms/index/latest.json', CATALOG_LIMITS.pageBytes).then((value) => followedFigure(parseCatalogPage(value, null), t)),
	]);
	return results.flatMap((result) => (result.status === 'fulfilled' && result.value ? [result.value] : []));
}
