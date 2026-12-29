import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChunkFormatError } from './decode';
import { LiveClient, backoffDelay, type LiveClientOptions } from './client';
import { feedLabel, feedStatus, STALE_AFTER_MS } from './freshness';
import { FlashRing } from './ring';
import { FakeFeed, FakeVisibility } from './testing';
import { textOf } from '../../i18n';

const T0 = Date.UTC(2026, 6, 15, 18) / 1000;
const POLL = 30_000;

let feed: FakeFeed;
let visibility: FakeVisibility;
let ring: FlashRing;
let errors: unknown[];
let current: LiveClient | undefined;

function client(options: Partial<LiveClientOptions> = {}): LiveClient {
	current = new LiveClient({
		baseUrl: 'https://data.example/',
		ring,
		fetch: feed.fetch,
		visibility,
		random: () => 0.5,
		onError: (error) => errors.push(error),
		pollIntervalMs: POLL,
		olderSpacingMs: 0,
		...options,
	});
	return current;
}

async function flush(): Promise<void> {
	for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Waits for a state reached while older chunks are held, when `settle` would never return. */
async function until(reached: () => boolean): Promise<void> {
	while (!reached()) await new Promise((resolve) => setImmediate(resolve));
}

/** Lets the running poll, including decompression, finish. */
async function settle(): Promise<void> {
	await flush();
	await current?.idle();
	await flush();
}

async function tick(ms: number): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms);
	await settle();
}

function duplicates(urls: string[]): string[] {
	return urls.filter((url, i) => urls.indexOf(url) !== i);
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	feed = new FakeFeed();
	visibility = new FakeVisibility();
	ring = new FlashRing(10_000);
	errors = [];
	current = undefined;
});

afterEach(() => {
	vi.useRealTimers();
});

describe('backoffDelay', () => {
	const backoff = { initialMs: 1000, maxMs: 10_000 };

	it('doubles and caps', () => {
		expect([1, 2, 3, 4, 5, 10].map((n) => backoffDelay(n, backoff, () => 1))).toEqual([
			1000, 2000, 4000, 8000, 10_000, 10_000,
		]);
	});

	it('jitters within [d/2, d]', () => {
		expect(backoffDelay(2, backoff, () => 0)).toBe(1000);
		expect(backoffDelay(2, backoff, () => 0.5)).toBe(1500);
	});
});

describe('LiveClient', () => {
	it('downloads the whole manifest on the first poll, then nothing new', async () => {
		for (let i = 0; i < 9; i++) await feed.publish(T0 + i * 30, 30, 5);
		const live = client();
		live.start();
		await settle();
		expect(feed.chunkRequests()).toHaveLength(9);
		expect(ring.size).toBe(45);

		await tick(POLL);
		expect(feed.manifestRequests()).toBe(2);
		expect(feed.chunkRequests()).toHaveLength(9);
		live.stop();
	});

	it('loads the chunks live mode plays first, then the older ones in one ring push per batch', async () => {
		const refs = [];
		for (let i = 0; i < 40; i++) refs.push(await feed.publish(T0 + i * 30, 30, 3));
		const push = vi.spyOn(ring, 'push');
		const live = client({ concurrency: 4, recentMs: 300_000 });
		live.start();
		await settle();
		const requested = feed.chunkRequests();
		expect(requested.slice(0, 10)).toEqual(refs.slice(30).map((ref) => `https://data.example/live/${ref.path}`));
		expect(push).toHaveBeenCalledTimes(11);
		expect(ring.size).toBe(120);
		for (let i = 1; i < ring.size; i++) expect(ring.time[ring.slot(i)]).toBeGreaterThanOrEqual(ring.time[ring.slot(i - 1)]);
		expect(live.coverageStart()).toBe(T0 * 1000);
		live.stop();
	});

	it('holds the older chunks while the page is near the rate limit, and keeps polling', async () => {
		for (let i = 0; i < 40; i++) await feed.publish(T0 + i * 30, 30, 1);
		let pressure = 200;
		const live = client({ recentMs: 300_000, pressure: () => pressure });
		live.start();
		await until(() => live.manifest !== null);
		await flush();
		expect(feed.chunkRequests()).toHaveLength(10);
		expect(live.manifest).not.toBeNull();

		await feed.publish(T0 + 40 * 30, 30, 1);
		await vi.advanceTimersByTimeAsync(POLL);
		await until(() => ring.size === 11);
		expect(feed.manifestRequests()).toBe(2);
		expect(feed.chunkRequests()).toHaveLength(11);

		pressure = 0;
		await tick(250);
		expect(feed.chunkRequests()).toHaveLength(41);
		expect(duplicates(feed.chunkRequests())).toEqual([]);
		expect(ring.size).toBe(41);
		expect(live.coverageStart()).toBe(T0 * 1000);
		live.stop();
	});

	it('loads the older chunks newest first, so coverage grows back without a gap', async () => {
		const refs = [];
		for (let i = 0; i < 80; i++) refs.push(await feed.publish(T0 + i * 30, 30, 1));
		const starts: (number | null)[] = [];
		const live = client({ recentMs: 300_000, concurrency: 1 });
		const push = vi.spyOn(ring, 'push').mockImplementation(function (this: FlashRing, chunk) {
			FlashRing.prototype.push.call(this, chunk);
			starts.push(live.coverageStart());
		});
		live.start();
		await settle();
		const older = feed.chunkRequests().slice(10);
		expect(older).toEqual(refs.slice(0, 70).reverse().map((ref) => `https://data.example/live/${ref.path}`));
		expect(push).toHaveBeenCalledTimes(13);
		expect(starts.slice(10)).toEqual([T0 + 40 * 30, T0 + 10 * 30, T0].map((t) => t * 1000));
		live.stop();
	});

	it('goes live when an older chunk is already deleted, and retries it without backing off', async () => {
		const old = await feed.publish(T0, 30, 1);
		for (let i = 1; i < 40; i++) await feed.publish(T0 + i * 30, 30, 1);
		const body = feed.files.get(old.path);
		feed.files.delete(old.path);
		const live = client({ now: () => T0 * 1000 + 1_200_000, recentMs: 300_000 });
		live.start();
		await settle();
		expect(live.failures).toBe(0);
		expect(errors).toHaveLength(1);
		expect(live.loadedAt).not.toBeNull();
		expect(ring.size).toBe(39);
		expect(feedLabel(feedStatus(live.manifest, live.loadedAt, T0 * 1000 + 1_200_000), textOf('en')).state).toBe('Live');

		feed.files.set(old.path, body as Uint8Array<ArrayBuffer>);
		await tick(POLL);
		expect(ring.size).toBe(40);
		live.stop();
	});

	it('reports every chunk it loads, once, with its manifest entry', async () => {
		await feed.publish(T0, 30, 2);
		const seen: [number, string][] = [];
		const live = client({ onChunk: (chunk, ref) => seen.push([chunk.count, ref.start]) });
		live.start();
		await settle();
		await feed.publish(T0 + 30, 20, 3);
		await tick(POLL);
		expect(seen).toEqual([
			[2, new Date(T0 * 1000).toISOString()],
			[3, new Date((T0 + 30) * 1000).toISOString()],
		]);
		live.stop();
	});

	it('resolves chunk paths against the manifest URL', async () => {
		await feed.publish(T0, 30, 1);
		const live = client({ baseUrl: 'https://data.example' });
		live.start();
		await settle();
		expect(feed.requests).toEqual([
			'https://data.example/live/manifest.json',
			`https://data.example/live/${feed.chunks[0].path}`,
		]);
		live.stop();
	});

	it('fetches only new chunks, whatever their duration, over a 10-minute session', async () => {
		let t = T0;
		const durations = [30, 12, 47, 30, 5];
		for (let i = 0; i < 40; i++) {
			await feed.publish(t, 30, 3);
			t += 30;
		}
		const live = client();
		live.start();
		await settle();
		for (let i = 0; i < 20; i++) {
			const d = durations[i % durations.length];
			await feed.publish(t, d, 3);
			t += d;
			feed.expire(40);
			await tick(POLL);
		}
		const chunks = feed.chunkRequests();
		expect(duplicates(chunks)).toEqual([]);
		expect(chunks).toHaveLength(60);
		expect(ring.written).toBe(180);
		live.stop();
	});

	it('pauses while hidden and catches up without duplicates on return', async () => {
		let t = T0;
		for (let i = 0; i < 10; i++, t += 30) await feed.publish(t, 30, 2);
		const live = client();
		live.start();
		await settle();

		visibility.set(true);
		const manifestsBefore = feed.manifestRequests();
		for (let i = 0; i < 10; i++, t += 30) {
			await feed.publish(t, 30, 2);
			await tick(POLL);
		}
		expect(feed.manifestRequests()).toBe(manifestsBefore);
		expect(feed.chunkRequests()).toHaveLength(10);

		visibility.set(false);
		await settle();
		expect(feed.manifestRequests()).toBe(manifestsBefore + 1);
		expect(feed.chunkRequests()).toHaveLength(20);
		expect(duplicates(feed.chunkRequests())).toEqual([]);
		expect(ring.written).toBe(40);

		await tick(POLL);
		expect(feed.chunkRequests()).toHaveLength(20);
		live.stop();
	});

	it('does not start polling in a hidden tab', async () => {
		visibility.set(true);
		const live = client();
		live.start();
		await tick(5 * POLL);
		expect(feed.requests).toEqual([]);
		live.stop();
	});

	it('dates freshness from the last fully loaded manifest, so a stalled feed shows as stale', async () => {
		let wall = Date.UTC(2026, 6, 15, 19);
		await feed.publish(T0, 30, 1);
		const live = client({ now: () => wall });
		live.start();
		await settle();
		expect(live.manifest?.chunks).toHaveLength(1);
		expect(live.loadedAt).toBe(wall);

		feed.failing = true;
		wall += STALE_AFTER_MS + 1;
		await tick(POLL);
		expect(live.loadedAt).toBe(wall - STALE_AFTER_MS - 1);
		expect(feedStatus(live.manifest, live.loadedAt, wall, live.failures > 0)).toMatchObject({
			stale: true,
			failing: true,
		});
		live.stop();
	});

	it('goes stale when manifests stay fresh but chunk downloads fail', async () => {
		let wall = T0 * 1000 + 30_000;
		await feed.publish(T0, 30, 1);
		const live = client({ now: () => wall });
		live.start();
		await settle();
		const written = ring.written;
		expect(feedLabel(feedStatus(live.manifest, live.loadedAt, wall), textOf('en')).state).toBe('Live');

		feed.failingChunks = true;
		for (let i = 1; i <= 8; i++) {
			wall += POLL;
			await feed.publish(T0 + i * 30, 30, 1);
			await vi.advanceTimersByTimeAsync(POLL);
			await settle();
		}
		const status = feedStatus(live.manifest, live.loadedAt, wall, live.failures > 0);
		expect(feed.manifest().generated_at).toBe(new Date(wall).toISOString());
		expect(ring.written).toBe(written);
		expect(live.failures).toBeGreaterThan(0);
		expect(status.stale).toBe(true);
		expect(feedLabel(status, textOf('en')).state).toBe('Delayed');
		live.stop();
	});

	it('covers only the windows of chunks it loaded', async () => {
		await feed.publish(T0, 30, 1);
		await feed.publish(T0 + 30, 30, 1);
		const missing = await feed.publish(T0 + 60, 30, 1);
		feed.files.delete(missing.path);
		const live = client();
		expect(live.covers(T0 * 1000)).toBe(false);
		expect(live.coverageStart()).toBeNull();
		live.start();
		await settle();

		expect(live.coverageStart()).toBe(T0 * 1000);
		expect(live.covers(T0 * 1000 + 45_000)).toBe(true);
		expect(live.covers(T0 * 1000 + 75_000)).toBe(false);
		expect(live.covers(T0 * 1000 - 1)).toBe(false);

		feed.expire(1);
		await tick(POLL);
		expect(live.covers(T0 * 1000)).toBe(false);
		live.stop();
	});

	it('backs off on errors and recovers', async () => {
		await feed.publish(T0, 30, 1);
		feed.failing = true;
		const live = client({ backoff: { initialMs: 1000, maxMs: 4000 } });
		live.start();
		await settle();
		expect(live.failures).toBe(1);

		const pollsAt = (ms: number) => tick(ms).then(() => feed.manifestRequests());
		expect(await pollsAt(749)).toBe(1);
		expect(await pollsAt(1)).toBe(2); // 1000 * 0.75
		expect(await pollsAt(1500)).toBe(3); // 2000 * 0.75
		expect(await pollsAt(3000)).toBe(4); // 4000 * 0.75
		expect(await pollsAt(3000)).toBe(5); // capped
		expect(live.failures).toBe(5);

		feed.failing = false;
		await tick(3000);
		expect(live.failures).toBe(0);
		expect(ring.size).toBe(1);
		expect(await pollsAt(POLL)).toBe(7);
		live.stop();
	});

	it('retries a chunk whose download failed, without refetching the others', async () => {
		await feed.publish(T0, 30, 1);
		const missing = await feed.publish(T0 + 30, 30, 1);
		const file = feed.files.get(missing.path);
		feed.files.delete(missing.path);
		const live = client({ backoff: { initialMs: 1000, maxMs: 1000 } });
		live.start();
		await settle();
		expect(live.failures).toBe(1);
		expect(ring.written).toBe(1);

		if (file) feed.files.set(missing.path, file);
		await tick(1000);
		expect(live.failures).toBe(0);
		expect(ring.written).toBe(2);
		expect(feed.chunkRequests().filter((url) => url.endsWith(feed.chunks[0].path))).toHaveLength(1);
		live.stop();
	});

	it('rejects chunks of another major version once', async () => {
		await feed.publish(T0, 30, 1, 3);
		await feed.publish(T0 + 30, 30, 2);
		const live = client();
		live.start();
		await settle();
		expect(ring.written).toBe(2);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toBeInstanceOf(ChunkFormatError);
		expect(live.failures).toBe(0);

		await tick(POLL);
		expect(feed.chunkRequests()).toHaveLength(2);
		live.stop();
	});

	it('rejects a manifest of another major version', async () => {
		await feed.publish(T0, 30, 1);
		feed.majorVersion = 3;
		const live = client();
		live.start();
		await settle();
		expect(feed.chunkRequests()).toEqual([]);
		expect(live.failures).toBe(1);
		live.stop();
	});

	it('ignores a poll while one is running and stops cleanly', async () => {
		for (let i = 0; i < 3; i++) await feed.publish(T0 + i * 30, 30, 1);
		const live = client();
		live.start();
		await live.poll();
		await settle();
		expect(feed.manifestRequests()).toBe(1);

		live.stop();
		await tick(10 * POLL);
		expect(feed.manifestRequests()).toBe(1);
	});
});
