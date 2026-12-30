import { DataTexture, NoColorSpace, RedFormat, RepeatWrapping, type Texture, TextureLoader } from 'three';
import type { DetailSource } from './detail';
import { boundedBody } from './response';
import { CLOUD_ARCHIVE_RULES } from '../../contract/cloud-archive';

/** One cloud opacity map (equirectangular, red channel: 0 clear, 1 opaque) and its observation time. */
export interface CloudFrame {
	texture: Texture;
	/** Observation time in UTC milliseconds, for the HUD. */
	time: number;
	/** Finer tiles of the same observation, if published. */
	detail?: DetailSource | null;
	/** Cold cloud tops of the same observation (ADR 0038), if published. */
	coldTops?: string | null;
	/** Relief light of the same observation, same mapping (ADR 0044), if asked for and published. */
	relief?: Texture | null;
	/** Stands in for a frame whose pictures were not downloaded. */
	empty?: boolean;
}

/** A frame without its pictures: enough for its time and cold tops while the layer is off. */
export function emptyCloudFrame(time: number): CloudFrame {
	const blank = () => new DataTexture(new Uint8Array(1), 1, 1, RedFormat);
	return { texture: blank(), relief: blank(), time, empty: true };
}

export function disposeFrame(frame: CloudFrame): void {
	frame.texture.dispose();
	frame.relief?.dispose();
}

export async function loadCloudFrame(
	url: string, time: number, loader = new TextureLoader(), signal?: AbortSignal, relief?: string | null,
): Promise<CloudFrame> {
	const [texture, light] = await Promise.all([
		loadTexture(url, loader, signal),
		relief ? loadTexture(relief, loader, signal).catch(() => null) : null,
	]);
	return relief ? { texture, time, relief: light } : { texture, time };
}

async function loadTexture(url: string, loader: TextureLoader, signal?: AbortSignal): Promise<Texture> {
	const response = await fetch(url, { signal });
	if (!response.ok) throw new Error('cloud texture unavailable');
	const bytes = await boundedBody(response, CLOUD_ARCHIVE_RULES.max_frame_bytes);
	signal?.throwIfAborted();
	const objectUrl = URL.createObjectURL(new Blob([bytes], { type: 'image/webp' }));
	let texture: Texture;
	try { texture = await loader.loadAsync(objectUrl); }
	finally { URL.revokeObjectURL(objectUrl); }
	if (signal?.aborted) { texture.dispose(); signal.throwIfAborted(); }
	texture.colorSpace = NoColorSpace;
	// One channel on the GPU: a quarter of the memory of the decoded RGBA image.
	texture.format = RedFormat;
	texture.wrapS = RepeatWrapping;
	return texture;
}
