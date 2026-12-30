import { describe, expect, it } from 'vitest';
import { TRACK_CURRENT_MS } from '../../globe/scene-time';
import s1 from '../../../../fixtures/storms/active/1.json';
import type { ActiveCell } from '../../contract/types';
import type { LiveSelection } from '../../globe/focus';
import { ACTIVE_STALE_MS } from '../../globe/focus/active';
import { ageSuffix, endedCaption, formatDate, formatTime, levelName, liveCaption, positionCaption, shownCaption, stormLabel, zoneLabel } from './format';
import { LANGS, textOf } from '../../i18n';

const t = textOf('en');
const fr = textOf('fr');
const PARIS = 'Europe/Paris';
const NEW_YORK = 'America/New_York';
const MIN = 60_000;

describe('HUD formatting', () => {
	it('shows the time and date of the zone', () => {
		const at = Date.UTC(2026, 6, 5, 3, 4, 9);
		expect(formatTime(at, PARIS)).toBe('05:04:09');
		expect(formatDate(at, PARIS)).toBe('05 Jul 2026');
		expect(formatTime(at, NEW_YORK)).toBe('23:04:09');
		expect(formatDate(at, NEW_YORK)).toBe('04 Jul 2026');
		expect(formatDate(at, PARIS, 'fr-FR')).toBe('05 juil. 2026');
		expect(formatDate(at, PARIS, 'pt-BR')).toBe('05 jul. 2026');
		expect(formatDate(at, PARIS, 'de-DE')).toBe('05. Juli 2026');
	});

	it('follows daylight saving time', () => {
		expect(formatTime(Date.UTC(2026, 9, 25, 0, 30), PARIS)).toBe('02:30:00');
		expect(formatTime(Date.UTC(2026, 9, 25, 1, 30), PARIS)).toBe('02:30:00');
		expect(formatTime(Date.UTC(2026, 9, 25, 2, 30), PARIS)).toBe('03:30:00');
	});

	it('names the zone by its offset, never a city', () => {
		expect(zoneLabel(PARIS, Date.UTC(2026, 0, 15))).toBe('UTC+1');
		expect(zoneLabel(PARIS, Date.UTC(2026, 6, 15))).toBe('UTC+2');
		expect(zoneLabel('America/New_York', Date.UTC(2026, 0, 15))).toBe('UTC\u22125');
		expect(zoneLabel('Asia/Kolkata')).toBe('UTC+5:30');
		expect(zoneLabel('Etc/GMT-2')).toBe('UTC+2');
		expect(zoneLabel('UTC')).toMatch(/^UTC(\+0)?$/);
	});

	it('gives an observation its age only when it is far from the scene', () => {
		const at = Date.UTC(2026, 6, 15, 18);
		expect(ageSuffix(at, at + 14 * MIN, t)).toBe('');
		expect(ageSuffix(at, at + 40 * MIN, t)).toBe(' · 40 min earlier');
		expect(ageSuffix(at, at - 20 * MIN, t)).toBe(' · 20 min later');
		expect(ageSuffix(at, at + 130 * MIN, t)).toBe(' · 2 h earlier');
	});

	it('captions the storm position, its age, or its absence', () => {
		const at = Date.UTC(2026, 6, 15, 18, 30);
		expect(positionCaption({ state: 'pending', time: null }, at, t)).toBe('');
		expect(positionCaption({ state: 'current', time: at }, at + 5 * MIN, t, 'UTC')).toBe('Position observed 18:30');
		expect(positionCaption({ state: 'current', time: at }, at + 45 * MIN, t, 'UTC')).toBe('Position observed 18:30 · 45 min earlier');
		expect(positionCaption({ state: 'current', time: at }, at + 45 * MIN, fr, 'UTC')).toBe('Position observée à 18:30 · 45 min plus tôt');
		expect(positionCaption({ state: 'lost', time: at }, at + TRACK_CURRENT_MS + MIN, t, 'UTC')).toBe('No position since 18:30');
	});

	it('names a storm with its country in the language of the page', () => {
		const orlando = { label: 'Orlando, Florida, United States', country_code: 'US' };
		expect(stormLabel(orlando, t)).toBe(orlando.label);
		expect(stormLabel(orlando, fr)).toBe('Orlando, Florida, États-Unis');
		expect(stormLabel({ label: 'Spain', country_code: 'ES' }, fr)).toBe('Espagne');
		expect(['es', 'pt', 'it', 'de'].map((lang) => stormLabel(orlando, textOf(lang)).split(', ')[2])).toEqual(['Estados Unidos', 'Estados Unidos', 'Stati Uniti', 'Vereinigte Staaten']);
		expect(stormLabel({ label: 'Somaliland', country_code: null }, fr)).toBe('Somaliland');
		expect(stormLabel({ label: 'Somewhere', country_code: '-99' }, fr)).toBe('Somewhere');
	});

	it('words a storm off a coast', () => {
		const algiers = { label: 'Mediterranean Sea, off Algiers, Algeria', country_code: null };
		expect(stormLabel(algiers, t)).toBe(algiers.label);
		expect(stormLabel(algiers, fr)).toBe('Mediterranean Sea, face à Algiers, Algeria');
	});

	it('names every level, and keeps to the known ones', () => {
		expect([1, 2, 3, 4, 5].map((level) => levelName(level, t))).toEqual(['Light', 'Moderate', 'Strong', 'Intense', 'Exceptional']);
		expect(levelName(6, t)).toBe('Exceptional');
	});
});

describe('storm captions', () => {
	const cell = { ...(s1.cells.find((c) => c.id === 'synthetic-tampa') as ActiveCell), name: 'Tampa' };
	const publishedAt = Date.parse(s1.published_at);
	const live: LiveSelection = { id: cell.id, cell, merged: null, end: null, splits: [], publishedAt };
	const point = { time: Date.parse('2026-07-15T18:31:00Z'), lat: 0, lon: 0, radiusKm: 10 };
	const observation = { state: 'current' as const, point, previous: null };
	const observed = Date.parse('2026-07-15T18:34:00Z');
	const caption = (selection: LiveSelection, wall = publishedAt, text = t) => liveCaption({ live: selection, observation, observed }, wall, text, 'UTC');

	it('names a live storm, its level and where it was last seen', () => {
		expect(caption(live)).toEqual(['Tampa · Intense electrical activity so far', 'Position observed 18:31']);
		expect(caption({ ...live, cell: { ...cell, name: null, level: 2 } })[0]).toBe('Storm · Moderate electrical activity so far');
		expect(liveCaption({ live: null, observation, observed }, publishedAt, t)).toEqual([]);
	});

	it('explains merges, splits, ends and late updates', () => {
		expect(caption({ ...live, merged: { name: 'Lakeland', at: Date.parse('2026-07-15T18:44:10Z') } })).toContain('Lakeland merged into it at 18:44');
		expect(caption({ ...live, splits: [{ ...cell, t_start: '2026-07-15T18:33:00Z' }] })).toContain('A cell split off at 18:33');
		expect(caption({ ...live, splits: [cell, cell] })).toContain('2 cells split off');
		expect(caption({ ...live, end: { reason: 'expired', tEnd: Date.parse('2026-07-15T18:41:02Z') } })[1]).toBe('Ended · last flash 18:41');
		expect(caption({ ...live, end: { reason: 'source-gap', tEnd: Date.parse('2026-07-15T18:29:40Z') } })[1]).toBe('No data from GLM East since 18:29');
		expect(caption({ ...live, end: { reason: 'lost', tEnd: null } })[1]).toBe('No longer tracked');
		expect(caption(live, publishedAt + ACTIVE_STALE_MS + 1).at(-1)).toBe('Updates delayed since 18:36');
		expect(caption(live, publishedAt + ACTIVE_STALE_MS)).toHaveLength(2);
	});

	it('says the same in French', () => {
		const wall = publishedAt + ACTIVE_STALE_MS + 1;
		const merged = { name: null, at: Date.parse('2026-07-15T18:44:10Z') };
		expect(caption({ ...live, merged, splits: [cell, cell] }, wall, fr)).toEqual([
			'Tampa · activité électrique intense jusqu’ici',
			'Position observée à 18:31',
			'L’orage suivi l’a rejoint à 18:44',
			'2 cellules s’en sont détachées',
			'Pas de mise à jour depuis 18:36',
		]);
	});

	it('marks the end of a closed replay storm once the scene passes its last flash', () => {
		const storm = { t_end: '2026-10-19T05:22:58Z', closed: true };
		expect(endedCaption(storm, Date.parse('2026-10-19T05:22:00Z'), t, 'UTC')).toBe('');
		expect(endedCaption(storm, Date.parse('2026-10-19T05:30:00Z'), t, 'UTC')).toBe('Ended · last flash 05:22');
		expect(endedCaption({ ...storm, closed: false }, Date.parse('2026-10-19T05:30:00Z'), t, 'UTC')).toBe('');
	});
});

describe('flashes shown caption', () => {
	it('says which flashes the choice shows', () => {
		expect(shownCaption(0, textOf('en'))).toBe('');
		expect(shownCaption(1, textOf('en'))).toBe('From the last minute');
		expect(shownCaption(30, textOf('fr'))).toBe('Ceux des 30 dernières minutes');
	});

	it('names the minutes in every language', () => {
		for (const lang of LANGS) expect(shownCaption(30, textOf(lang))).toContain('30');
	});
});
