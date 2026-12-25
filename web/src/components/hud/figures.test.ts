import { describe, expect, it } from 'vitest';
import manifestFixture from '../../../../fixtures/live/manifest.json';
import highlightsFixture from '../../../../fixtures/storms/highlights.json';
import latestFixture from '../../../../fixtures/storms/index/latest.json';
import type { LiveManifest, StormHighlights } from '../../contract/types';
import { biggestStormFigure, flashesFigure, loadFigures } from './figures';
import { textOf } from '../../i18n';

const t = textOf('en');
const manifest = manifestFixture as LiveManifest;
const highlights = highlightsFixture as StormHighlights;
const NOW = Date.parse(manifest.generated_at) + 20_000;

const FILES: Record<string, unknown> = {
	'/live/manifest.json': manifest,
	'/storms/highlights.json': highlights,
	'/storms/index/latest.json': latestFixture,
};
const serve = (files: Record<string, unknown>): typeof fetch => async (input) => {
	const { pathname } = new URL(String(input));
	return pathname in files ? Response.json(files[pathname]) : new Response('', { status: 404 });
};
const without = (path: string) => Object.fromEntries(Object.entries(FILES).filter(([key]) => key !== path));

describe('loadFigures', () => {
	it('reads the three published files', async () => {
		expect(await loadFigures(t, 'https://feed.test/', NOW, serve(FILES))).toEqual([
			{ value: 158_874, label: 'flashes in the last hour' },
			{ value: 3, label: 'flashes in one storm this week, Orlando, Florida, United States' },
			{ value: 1, label: 'storms followed so far' },
		]);
	});

	it('speaks the language of the page', async () => {
		expect((await loadFigures(textOf('fr'), 'https://feed.test/', NOW, serve(FILES))).map((figure) => figure.label)).toEqual([
			'éclairs depuis une heure',
			'éclairs dans un seul orage cette semaine, Orlando, Florida, États-Unis',
			'orages suivis à ce jour',
		]);
	});

	it.each(Object.keys(FILES).map((path, i) => [path, i] as const))('leaves out only the figure of a missing %s', async (path, i) => {
		const all = await loadFigures(t, 'https://feed.test/', NOW, serve(FILES));
		expect(await loadFigures(t, 'https://feed.test/', NOW, serve(without(path)))).toEqual(all.filter((_, j) => j !== i));
	});

	it('leaves out unreadable files and network failures', async () => {
		const broken = { ...FILES, '/live/manifest.json': { schema_version: '2.0.0', generated_at: manifest.generated_at }, '/storms/highlights.json': [] };
		expect(await loadFigures(t, 'https://feed.test/', NOW, serve(broken))).toHaveLength(1);
		expect(await loadFigures(t, 'https://feed.test/', NOW, async () => { throw new TypeError('offline'); })).toEqual([]);
	});
});

describe('flashesFigure', () => {
	it('is unknown when the feed is late or its version is not ours', () => {
		expect(flashesFigure(manifest, NOW + 3_600_000, t)).toBeNull();
		expect(flashesFigure({ ...manifest, schema_version: '99.0.0' } as unknown as LiveManifest, NOW, t)).toBeNull();
	});
});

describe('biggestStormFigure', () => {
	const [item] = highlights.highlights;
	const storm = (label: string, flashes: number) => ({ ...item, storm: { ...item.storm, label, flashes } });

	it('picks the storm with the most flashes, whatever its title', () => {
		const list = { ...highlights, highlights: [storm('Coronda', 99_061), storm('Cordoba', 503_230), storm('Aegean Sea', 10_311)] };
		expect(biggestStormFigure(list, NOW, t)).toEqual({ value: 503_230, label: 'flashes in one storm this week, Cordoba' });
	});

	it('is unknown without highlights or a day after the last publication', () => {
		expect(biggestStormFigure({ ...highlights, highlights: [] }, NOW, t)).toBeNull();
		expect(biggestStormFigure(highlights, NOW + 25 * 3_600_000, t)).toBeNull();
	});
});
