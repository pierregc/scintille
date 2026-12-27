import { type CloudDetailRef, type DetailSource, detailSource } from './detail';

/** Texture tiers published under `live/clouds/<tier>/` (docs/data-contract.md). */
export type CloudTier = '2k' | '4k';

export interface CloudTexture {
	path: string;
	width: number;
	height: number;
	size_bytes: number;
}

export interface CloudFrameRef {
	time: string;
	published_at: string;
	product: string;
	reference: string;
	textures: Partial<Record<CloudTier, CloudTexture>>;
	detail?: CloudDetailRef | null;
	/** Cold cloud tops where no lightning source sees (ADR 0038). */
	cold_tops?: { path: string; count: number; size_bytes: number } | null;
	/** Relief light per tier (ADR 0044). */
	relief?: Partial<Record<CloudTier, CloudTexture>> | null;
}

export interface CloudManifest {
	generated_at: string;
	window_seconds: number;
	attribution: string;
	/** Oldest first. */
	frames: CloudFrameRef[];
}

/** A frame to load: its observation time (UTC ms), texture URL for one tier and detail tiles. */
export interface CloudFrameSource {
	time: number;
	url: string;
	detail: DetailSource | null;
	coldTops: string | null;
	relief: string | null;
}

export class CloudManifestError extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** Checks the fields the client relies on; throws `CloudManifestError` otherwise. */
export function parseCloudManifest(json: unknown): CloudManifest {
	if (!isRecord(json) || !Array.isArray(json.frames) || typeof json.attribution !== 'string') {
		throw new CloudManifestError('cloud manifest: missing frames or attribution');
	}
	for (const frame of json.frames as unknown[]) {
		if (!isRecord(frame) || Number.isNaN(Date.parse(String(frame.time))) || !isRecord(frame.textures)) {
			throw new CloudManifestError('cloud manifest: invalid frame');
		}
	}
	return json as unknown as CloudManifest;
}

export function coldTopsUrl(frame: Pick<CloudFrameRef, 'cold_tops'>, manifestUrl: string): string | null {
	return typeof frame.cold_tops?.path === 'string' ? new URL(frame.cold_tops.path, manifestUrl).href : null;
}

export function reliefUrl(frame: Pick<CloudFrameRef, 'relief'>, tier: CloudTier, manifestUrl: string): string | null {
	const path = frame.relief?.[tier]?.path;
	return typeof path === 'string' ? new URL(path, manifestUrl).href : null;
}

/** The newest `count` frames that have `tier`, oldest first, with absolute texture URLs. */
export function frameSources(
	manifest: Pick<CloudManifest, 'frames'>,
	tier: CloudTier,
	manifestUrl: string,
	count: number,
): CloudFrameSource[] {
	const sources = manifest.frames
		.filter((f) => typeof f.textures[tier]?.path === 'string')
		.map((f) => ({
			time: Date.parse(f.time),
			url: new URL(f.textures[tier]?.path ?? '', manifestUrl).href,
			detail: detailSource(f.detail, manifestUrl),
			coldTops: coldTopsUrl(f, manifestUrl),
			relief: reliefUrl(f, tier, manifestUrl),
		}))
		.sort((a, b) => a.time - b.time);
	return sources.slice(Math.max(0, sources.length - count));
}
