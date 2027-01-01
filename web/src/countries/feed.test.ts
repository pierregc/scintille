import { describe, expect, it, vi } from 'vitest';
import france from '../../../fixtures/regions/FR.json';
import index from '../../../fixtures/regions/index.json';
import nights from '../../../fixtures/regions/nights.json';
import { fixtureBucket, readCountry } from './feed';
import { countryBySlug } from './list';

const country = countryBySlug('france') ?? expect.fail();
const bucket = (files: Record<string, unknown>) => ({
	get: vi.fn(async (key: string) => (files[key] !== undefined ? { text: async () => (typeof files[key] === 'string' ? files[key] : JSON.stringify(files[key])) } : null)),
});
const whole = { 'regions/index.json': index, 'regions/FR.json': france, 'regions/nights.json': nights };

describe('files of a country page', () => {
	it('reads three objects', async () => {
		const source = bucket(whole);
		const night = { ...nights.nights.find(({ code }) => code === 'FR'), until: nights.until };
		await expect(readCountry(source, country)).resolves.toEqual({ index, detail: france, night });
		expect(source.get).toHaveBeenCalledTimes(3);
	});

	it('does without the nights when they are missing, unreadable or without the country', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		for (const file of [undefined, '{"schema_version": "2.', { ...nights, nights: [] }]) {
			const files = await readCountry(bucket({ ...whole, 'regions/nights.json': file }), country);
			expect(files.night).toBeUndefined();
		}
	});

	it.each([
		['the index is missing', { 'regions/FR.json': france }],
		['the country is missing', { 'regions/index.json': index }],
		['a file is cut', { ...whole, 'regions/FR.json': JSON.stringify(france).slice(0, 900) }],
		['the contract has another major version', { ...whole, 'regions/index.json': { ...index, schema_version: '3.0.0' } }],
		['the file is of another country', { ...whole, 'regions/FR.json': { ...france, code: 'BR' } }],
		['the hour is unreadable', { ...whole, 'regions/index.json': { ...index, until: 'soon' } }],
	])('fails when %s', async (_, files) => {
		await expect(readCountry(bucket(files), country)).rejects.toThrow();
	});

	it('fails when R2 is down', async () => {
		await expect(readCountry({ get: () => Promise.reject(new Error('R2')) }, country)).rejects.toThrow('R2');
	});

	it('reads the fixtures of a Preview from its own files', async () => {
		const fetch = vi.fn(async (url: URL) => (url.pathname === '/_replay-fixtures/regions/FR.json' ? new Response('{}') : new Response(null, { status: 404 })));
		expect(await (await fixtureBucket({ fetch }).get('regions/FR.json'))?.text()).toBe('{}');
		expect(await fixtureBucket({ fetch }).get('regions/ES.json')).toBeNull();
	});
});
