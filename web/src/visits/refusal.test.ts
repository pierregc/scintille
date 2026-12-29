import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadBeacon } from '../analytics/beacon';
import { isRefused, setRefused } from './refusal';

const saved = new Map<string, string>();
const append = vi.fn();

beforeEach(() => {
	saved.clear();
	append.mockClear();
	vi.stubGlobal('navigator', {});
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => saved.get(key) ?? null,
		setItem: (key: string, value: string) => saved.set(key, value),
		removeItem: (key: string) => saved.delete(key),
	});
	vi.stubGlobal('document', { createElement: () => ({ dataset: {} }), head: { append } });
});
afterEach(() => vi.unstubAllGlobals());

it('writes one fixed value on a refusal and nothing before, then deletes it', () => {
	expect(isRefused()).toBe(false);
	expect(saved.size).toBe(0);
	setRefused(true);
	expect(isRefused()).toBe(true);
	expect([...saved]).toEqual([['scintille.visits', 'refused']]);
	setRefused(false);
	expect(saved.size).toBe(0);
});

it('respects Global Privacy Control, and counts nobody who could not refuse', () => {
	vi.stubGlobal('navigator', { globalPrivacyControl: true });
	expect(isRefused()).toBe(true);
	vi.stubGlobal('navigator', {});
	vi.stubGlobal('localStorage', undefined);
	expect(isRefused()).toBe(true);
	expect(() => setRefused(true)).not.toThrow();
});

it('loads the Cloudflare script only without a refusal', () => {
	loadBeacon('{"token":"x"}');
	expect(append).toHaveBeenCalledOnce();
	setRefused(true);
	loadBeacon('{"token":"x"}');
	loadBeacon(null);
	expect(append).toHaveBeenCalledOnce();
});
