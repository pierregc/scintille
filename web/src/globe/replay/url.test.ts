import { describe, expect, it } from 'vitest';
import { inMapRange } from '../map/mode';
import { parseLiveView, parsePast, parseReplayLocation, replayUrl, withoutPast } from './url';

it('round trips a heading and leaves north out of the link', () => {
	const view = { lat: 28.5, lon: -81.3, altitude: 740, tilt: 60, heading: 97.5 };
	const url = replayUrl(new URL('https://scintille.app/'), { slug: 'storm-one', speed: 60, paused: false, view });
	expect(url.searchParams.get('view')).toBe('28.50000,-81.30000,740.000,60.000,97.500');
	expect(parseReplayLocation(url)?.view).toEqual(view);
	const north = replayUrl(url, { slug: 'storm-one', speed: 60, paused: false, view: { ...view, heading: 0 } });
	expect(north.searchParams.get('view')?.split(',')).toHaveLength(4);
	expect(parseReplayLocation(new URL('https://scintille.app/?storm=a&view=1,2,740,60,-90'))?.view?.heading).toBe(270);
});

it('round trips a raised gaze up to 90 degrees and keeps tilts up to 80 unchanged', () => {
	for (const tilt of [12, 80, 85.5, 90]) {
		const view = { lat: 28.5, lon: -81.3, altitude: 400, tilt };
		const url = replayUrl(new URL('https://scintille.app/'), { slug: 'storm-one', speed: 60, paused: false, view });
		expect(parseReplayLocation(url)?.view).toEqual(view);
	}
});

it('round trips time, speed, paused state and supported camera values while retaining unrelated parameters', () => {
	const state = { slug: 'storm-one', time: Date.parse('2026-07-15T18:01:02.123Z'), speed: 30, paused: true,
		view: { lat: 28.5, lon: -81.3, altitude: 2000, tilt: 12 } };
	const url = replayUrl(new URL('https://scintille.app/?quality=low&debug=1#globe'), state);
	expect(parseReplayLocation(url)).toEqual(state);
	expect(url.searchParams.get('quality')).toBe('low');
	expect(url.hash).toBe('#globe');
	const live = replayUrl(url, null);
	expect(live.searchParams.has('storm')).toBe(false);
	expect(live.searchParams.get('debug')).toBe('1');
});

it('reads a live view without a storm, from higher up on a screen narrower than tall', () => {
	const url = new URL('https://scintille.app/fr/?view=46.5,2.5,1600,0');
	expect(parseReplayLocation(url)).toBeNull();
	expect(parseLiveView(url, 1.6)).toEqual({ lat: 46.5, lon: 2.5, altitude: 1600, tilt: 0 });
	expect(parseLiveView(url, 0.5)?.altitude).toBe(3200);
	const town = new URL('https://scintille.app/es/?view=-31.4,-58,250,0');
	expect(parseLiveView(town, 0.8)?.altitude).toBe(312.5);
	expect(inMapRange(parseLiveView(town, 0.46)?.altitude ?? Infinity, false)).toBe(true);
	for (const search of ['', '?view=91,0,20,0', '?view=1,2', '?storm=one&view=46.5,2.5,1600,0']) expect(parseLiveView(new URL(`https://scintille.app/${search}`), 1)).toBeUndefined();
});

it('keeps a live view in the address until a storm opens', () => {
	const url = new URL('https://scintille.app/?view=46.5,2.5,1600,0&debug=1');
	expect(replayUrl(url, null).href).toBe(url.href);
	const storm = replayUrl(url, { slug: 'storm-one', speed: 60, paused: false });
	expect(storm.search).toBe('?debug=1&storm=storm-one&speed=60');
	expect(replayUrl(storm, null).search).toBe('?debug=1');
});

it('reads a past moment without a storm, and leaves nothing of it behind', () => {
	const url = new URL('https://scintille.app/es/?time=2026-12-29T01:05:00Z&view=-2.196,-79.886,400,0&speed=600&paused=1&debug=1');
	expect(parsePast(url)).toEqual({ time: Date.UTC(2026, 11, 29, 1, 5), speed: 600, paused: true });
	expect(withoutPast(url).search).toBe('?debug=1');
	expect(parsePast(new URL('https://scintille.app/?time=2026-12-29T01:05:00Z'))).toMatchObject({ speed: 60, paused: false });
	for (const search of ['', '?view=1,2,400,0', '?time=yesterday', '?time=2026-02-30T00:00:00Z', '?time=2026-12-29T01:05:00Z&storm=one']) {
		const other = new URL(`https://scintille.app/${search}`);
		expect(parsePast(other)).toBeNull();
		if (!search.startsWith('?time=y') && !search.startsWith('?time=2026-02')) expect(withoutPast(other).href).toBe(other.href);
	}
});

describe('URL validation', () => {
	it.each(['../secret', '', 'UPPER', 'a/b'])('rejects invalid slugs (%s)', (slug) => {
		const url = new URL('https://scintille.app/'); url.searchParams.set('storm', slug);
		expect(parseReplayLocation(url)).toBeNull();
	});
	it('defaults malformed optional values and bounds altitude/tilt', () => {
		const state = parseReplayLocation(new URL('https://scintille.app/?storm=one&speed=Infinity&time=2026-02-30T00:00:00Z&view=0,180,-50,900'));
		expect(state).toMatchObject({ speed: 60, time: undefined, view: { altitude: 20, tilt: 90 } });
		for (const view of ['NaN,0,20,0', '0,0', '91,0,20,0', '0,,20,0']) {
			const url = new URL('https://scintille.app/?storm=one'); url.searchParams.set('view', view);
			expect(parseReplayLocation(url)?.view).toBeUndefined();
		}
	});
});
