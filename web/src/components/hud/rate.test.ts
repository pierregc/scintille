import { describe, expect, it } from 'vitest';
import { QUALITY_FLAG_VALUES } from '../../contract/types';
import { decodeChunk } from '../../globe/live/decode';
import { NO_DELAY, SourceDelays } from '../../globe/live/delay';
import { FlashRing } from '../../globe/live/ring';
import { encodeChunk, type FakeFlash } from '../../globe/live/testing';
import type { ChunkRef, LiveManifest } from '../../contract/types';
import { flashRate, rateLabel, excludedRate } from './rate';
import { textOf } from '../../i18n';

const t = textOf('en');
const START = 1_800_000_000;
const T0 = START * 1000;

function ring(flashes: FakeFlash[]): FlashRing {
	const r = new FlashRing(64);
	r.push(decodeChunk(encodeChunk(START, flashes).buffer));
	return r;
}

describe('flashRate', () => {
	it('counts the flashes shown during the window', () => {
		const r = ring([
			{ offsetMs: 0, lat: 0, lon: 0, source: 0 },
			{ offsetMs: 30_000, lat: 0, lon: 0, source: 0 },
			{ offsetMs: 70_000, lat: 0, lon: 0, source: 1 },
			{ offsetMs: 90_000, lat: 0, lon: 0, source: 2 },
			{ offsetMs: 95_000, lat: 0, lon: 0, source: 0 },
		]);
		expect(flashRate(r, NO_DELAY, T0 + 95_000, 60_000)).toBeCloseTo(3 / 60);
	});

	it('follows each source delay', () => {
		const delays = new SourceDelays({ 'glm-east': 0, 'glm-west': 0, 'mtg-li': 600_000 });
		const r = ring([
			{ offsetMs: 0, lat: 0, lon: 0, source: 2 },
			{ offsetMs: 600_000, lat: 0, lon: 0, source: 0 },
			{ offsetMs: 610_000, lat: 0, lon: 0, source: 2 },
		]);
		expect(flashRate(r, delays, T0 + 630_000, 60_000)).toBeCloseTo(2 / 60);
	});

	it('skips flashes owned by another satellite', () => {
		const r = ring([
			{ offsetMs: 0, lat: 0, lon: 0, source: 0 },
			{ offsetMs: 1_000, lat: 0, lon: 0, source: 1 },
		]);
		r.quality[r.slot(1)] = 1 << QUALITY_FLAG_VALUES.indexOf('outside-owner-zone');
		expect(flashRate(r, NO_DELAY, T0 + 5_000)).toBeCloseTo(1 / 10);
	});
});

describe('excludedRate', () => {
	const manifest = (counts: (number | null | undefined)[]) =>
		({
			chunks: counts.map((received_count, i) => ({
				start: new Date(T0 + i * 20_000).toISOString(),
				end: new Date(T0 + (i + 1) * 20_000).toISOString(),
				flash_count: 200,
				received_count,
			})) as ChunkRef[],
		}) as LiveManifest;

	it('averages the last minute of chunks', () => {
		expect(excludedRate(manifest([9000, 300, 600, 900]), 60_000)).toBeCloseTo(20);
	});

	it('spreads an MTG LI file over its 10 minutes', () => {
		const counts = Array<number>(30).fill(200);
		counts[29] = 800;
		expect(excludedRate(manifest(counts))).toBeCloseTo(1);
	});

	it('is unknown without counts', () => {
		expect(excludedRate(manifest([300, undefined, 900]))).toBeNull();
		expect(excludedRate(manifest([300, null, 900]))).toBeNull();
		expect(excludedRate(manifest([]))).toBeNull();
		expect(excludedRate(null)).toBeNull();
	});
});

describe('rateLabel', () => {
	it('rounds large rates and keeps a decimal for small ones', () => {
		expect(rateLabel(47.4, null, t)).toBe('47 flashes/s shown');
		expect(rateLabel(3.26, null, t)).toBe('3.3 flashes/s shown');
		expect(rateLabel(0, null, t)).toBe('0.0 flashes/s shown');
	});

	it('adds what was left out to get the received rate', () => {
		expect(rateLabel(47.4, 13.8, t)).toBe('47 flashes/s shown · 61 received');
		expect(rateLabel(3.26, 1, textOf('fr'))).toBe('3,3 éclairs/s · 4,3 reçus');
	});
});
