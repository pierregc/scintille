import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { objectHeaders, plan, SURFACE, surfacePlan } from './r2-upload.mjs';

interface R2Binding {
	binding: string;
	bucket_name: string;
}

interface D1Binding {
	binding: string;
	database_name: string;
	database_id: string;
	preview_database_id?: string;
	migrations_dir?: string;
}

const raw = readFileSync(join(import.meta.dirname, '..', 'wrangler.jsonc'), 'utf8');
const config = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '')) as {
	r2_buckets: R2Binding[];
	d1_databases: D1Binding[];
	vars: Record<string, string | number>;
	triggers: { crons: string[] };
	observability: { enabled: boolean };
	previews: { r2_buckets: R2Binding[]; d1_databases: D1Binding[]; vars: Record<string, string | number> };
	assets: { run_worker_first: boolean };
	cache: { enabled: boolean };
	routes: { pattern: string; custom_domain: boolean }[];
};

describe('wrangler.jsonc', () => {
	it('binds production to scintille-live', () => {
		expect(config.r2_buckets).toEqual([{ binding: 'LIVE', bucket_name: 'scintille-live' }]);
		expect(config.d1_databases.map((db) => [db.binding, db.database_name])).toEqual([['SEARCH', 'scintille-search'], ['VISITS', 'scintille-visits']]);
		expect(config.routes).toEqual([{ pattern: 'scintille.app', custom_domain: true }]);
	});

	it('never binds a Preview to production data', () => {
		expect(config.previews.r2_buckets).toEqual([{ binding: 'LIVE', bucket_name: 'scintille-live-preview' }]);
		expect(JSON.stringify(config.previews)).not.toMatch(/"scintille-live"/);
		expect(config.previews.d1_databases.map((db) => [db.binding, db.database_name])).toEqual([['SEARCH', 'scintille-search-preview'], ['VISITS', 'scintille-visits-preview']]);
		const production = config.d1_databases.map((db) => db.database_id);
		for (const db of config.previews.d1_databases) expect(production).not.toContain(db.database_id);
	});

	it('migrates the visit counters of production and of Previews', () => {
		const [production, preview] = [config, config.previews].map(({ d1_databases }) => d1_databases[1]);
		expect(production.preview_database_id).toBe(preview.database_id);
		expect(production.migrations_dir).toBe('migrations/visits');
	});

	it('keeps the visits closed, within 40,000 rows a day, without logs (ADR 0045)', () => {
		expect(config.vars.VISITS_COLLECTION).toBe('closed');
		expect(config.vars.VISITS_ORIGIN).toBe('https://scintille.app');
		expect(config.previews.vars.VISITS_ORIGIN).toBeUndefined();
		expect(Number(config.vars.VISITS_ROWS) + Number(config.previews.vars.VISITS_ROWS)).toBe(40_000);
		expect(config.triggers.crons).toHaveLength(1);
		expect(config.observability.enabled).toBe(false);
	});

	it('keeps static assets in front of the Worker and Workers Cache off', () => {
		expect(config.assets.run_worker_first).toBe(false);
		expect(config.cache.enabled).toBe(false);
	});
});

describe('r2-upload', () => {
	it('sets the live feed contract headers', () => {
		expect(objectHeaders('live/manifest.json')?.cache).toBe('public, max-age=10');
		expect(objectHeaders('live/chunks/20260715T180000Z.bin.gz')?.cache).toBe('public, max-age=31536000, immutable');
		expect(objectHeaders('README.md')).toBeUndefined();
	});

	it('groups files by headers under a prefix', () => {
		const groups = plan(['/o/4k/day.webp', '/o/4k/day.ktx2', '/o/2k/mask.webp', '/o/notes.txt'], '/o', 'textures/v1');
		expect(groups.map((g) => g.entries.map((e: { key: string }) => e.key))).toEqual([
			['textures/v1/4k/day.webp', 'textures/v1/2k/mask.webp'],
			['textures/v1/4k/day.ktx2'],
		]);
	});

	it('uploads the surface tiles before their manifest', () => {
		const groups = surfacePlan([join(SURFACE, 'manifest.json'), join(SURFACE, 'day/5/3-2.webp'), join(SURFACE, 'night/2/0-0.webp')]);
		expect(groups.map((g) => [g.cache, g.entries.map((e: { key: string }) => e.key)])).toEqual([
			['public, max-age=31536000, immutable', ['textures/v3/day/5/3-2.webp', 'textures/v3/night/2/0-0.webp']],
			['public, max-age=10', ['textures/v3/manifest.json']],
		]);
	});
});
