import type { LiveManifest, StormHighlights, StormIndexPage } from '../../contract/types';
import { boundedBody } from '../../globe/clouds/response';
import { liveBaseUrl } from '../../globe/live';
import { CONTRACT_MAJOR } from '../../globe/live/decode';
import { STALE_AFTER_MS } from '../../globe/live/freshness';
import { CATALOG_LIMITS, parseCatalogPage, parseHighlights } from '../../globe/replay/catalog';

const MANIFEST_BYTES = 512 * 1024;
const TIMEOUT_MS = 10_000;

export interface Figure {
	value: number;
	label: string;
}

/** Flashes of the last hour, or null once the feed is late. */
export function flashesFigure(manifest: LiveManifest, now: number): Figure | null {
	if (Number(String(manifest.schema_version).split('.')[0]) !== CONTRACT_MAJOR) return null;
	if (!(now - Date.parse(manifest.generated_at) <= STALE_AFTER_MS)) return null;
	const value = manifest.chunks.reduce((sum, chunk) => sum + chunk.flash_count, 0);
	return value > 0 ? { value, label: 'flashes in the last hour' } : null;
}

/** The highlighted storm with the most flashes; highlights go back 7 days at most. */
export function biggestStormFigure({ highlights, published_at }: StormHighlights, now: number): Figure | null {
	if (!highlights.length || now - Date.parse(published_at) > CATALOG_LIMITS.staleMs) return null;
	const { storm } = highlights.reduce((best, item) => (item.storm.flashes > best.storm.flashes ? item : best));
	return { value: storm.flashes, label: `flashes in one storm this week, ${storm.label}` };
}

export function followedFigure({ total_storms }: StormIndexPage): Figure | null {
	return total_storms > 0 ? { value: total_storms, label: 'storms followed so far' } : null;
}

/** The figures whose file could be read, in display order. */
export async function loadFigures(baseUrl = liveBaseUrl(), now = Date.now(), fetchFn: typeof fetch = fetch): Promise<Figure[]> {
	const read = async (path: string, maxBytes: number): Promise<unknown> => {
		const response = await fetchFn(new URL(path, baseUrl), { signal: AbortSignal.timeout(TIMEOUT_MS) });
		if (!response.ok) throw new Error(`${path} HTTP ${response.status}`);
		return JSON.parse(new TextDecoder().decode(await boundedBody(response, maxBytes)));
	};
	const results = await Promise.allSettled([
		read('live/manifest.json', MANIFEST_BYTES).then((value) => flashesFigure(value as LiveManifest, now)),
		read('storms/highlights.json', CATALOG_LIMITS.highlightBytes).then((value) => biggestStormFigure(parseHighlights(value), now)),
		read('storms/index/latest.json', CATALOG_LIMITS.pageBytes).then((value) => followedFigure(parseCatalogPage(value, null))),
	]);
	return results.flatMap((result) => (result.status === 'fulfilled' && result.value ? [result.value] : []));
}
