// @ts-check
import { copyFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { buildInfo } from './build-info.mjs';
import { framingFixtures } from './framing-fixtures.ts';

/** @param {string} headers */
export const allowDemo = (headers) => headers.replace("connect-src 'self'", "connect-src 'self' https://raw.githubusercontent.com");

/** @returns {import('astro').AstroIntegration} */
export function replayFixtures() {
	return {
		name: 'scintille-replay-fixtures',
		hooks: {
			'astro:build:done': async ({ dir }) => {
				if (buildInfo().pr === null) return;
				// The relief demo (ADR 0044) is read from a branch of the repository.
				const headers = join(fileURLToPath(dir), '_headers');
				await writeFile(headers, allowDemo(await readFile(headers, 'utf8')));
				const root = fileURLToPath(new URL('../../fixtures/', import.meta.url));
				const metadataPath = 'storms/2026-07-15-orlando.json';
				/** @type {import('../src/contract/types').StormDetail} */
				const metadata = JSON.parse(await readFile(join(root, metadataPath), 'utf8'));
				for (const path of ['storms/index/0.json', 'storms/index/latest.json', 'storms/highlights.json', metadataPath, ...metadata.replay.chunks.map((chunk) => chunk.path)]) {
					const target = join(fileURLToPath(dir), '_replay-fixtures', path);
					await mkdir(dirname(target), { recursive: true });
					await copyFile(join(root, path), target);
				}
				await cp(join(root, 'regions'), join(fileURLToPath(dir), '_replay-fixtures', 'regions'), { recursive: true });
				const cloudPath = 'archive/clouds/manifests/2026-07-15.json';
				/** @type {import('../src/globe/clouds/manifest').CloudManifest} */
				const cloud = JSON.parse(await readFile(join(root, cloudPath), 'utf8'));
				for (const path of [cloudPath, ...new Set(cloud.frames.flatMap((frame) =>
					Object.values(frame.textures).map((texture) => join(dirname(cloudPath), texture.path))))]) {
					const target = join(fileURLToPath(dir), '_replay-fixtures', path);
					await mkdir(dirname(target), { recursive: true });
					await copyFile(join(root, path), target);
				}
				for (const [path, body] of framingFixtures()) {
					const target = join(fileURLToPath(dir), '_replay-fixtures', path);
					await mkdir(dirname(target), { recursive: true });
					await writeFile(target, body);
				}
			},
		},
	};
}
