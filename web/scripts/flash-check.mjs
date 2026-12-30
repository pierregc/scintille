// Checks that recorded flashes light the page, frozen in time, on the globe and on the map (#570).
// Usage (from web/, after `pnpm build`): node scripts/flash-check.mjs [--out <dir>] [--dist dist/client]
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, normalize } from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import sharp from 'sharp';

/* global window, document */

const { values: o } = parseArgs({
	options: {
		dist: { type: 'string', default: 'dist/client' },
		out: { type: 'string' },
	},
});
const FIXTURES = fileURLToPath(new URL('../../fixtures/', import.meta.url));
const SITE = 'http://localhost';
const NOW = '2026-07-15T18:58:00Z';
/** Age of a flash when the scene is frozen. */
const AGE_MS = 90;
const RADIUS_PX = 150;
/** A view fails under this share of the light it was measured at. */
const MIN_SHARE = 0.5;
/** Lone daytime flashes of the fixture hour, with the light each view had when #549 was fixed. */
const FLASHES = [
	{ time: '2026-07-15T18:56:19.693Z', lat: 2.749, lon: -52.187, light: { globe: 18.7, map: 96.5, 'map-tilt': 397 } },
	{ time: '2026-07-15T18:57:09.835Z', lat: 1.637, lon: -55.428, light: { globe: 3.4, map: 22.4, 'map-tilt': 93.2 } },
];
const VIEWS = [
	{ name: 'globe', altitude: 6000, tilt: 0.01 },
	{ name: 'map', altitude: 300, tilt: 0.01 },
	{ name: 'map-tilt', altitude: 100, tilt: 45 },
];
const TYPES = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', json: 'application/json', webp: 'image/webp', svg: 'image/svg+xml', woff2: 'font/woff2' };

const fromDisk = async (route, root, path) => {
	const file = join(root, normalize(path.endsWith('/') ? `${path}index.html` : path));
	const body = await readFile(file).catch(() => null);
	if (!body) return route.fulfill({ status: 404, body: '' });
	return route.fulfill({ body, contentType: TYPES[file.split('.').at(-1)] ?? 'application/octet-stream', headers: { 'Access-Control-Allow-Origin': '*' } });
};
const flat = (color) => sharp({ create: { width: 64, height: 32, channels: 3, background: color } }).webp({ lossless: true }).toBuffer();
const TEXTURES = { day: await flat('#1b2a3a'), night: await flat('#000000'), mask: await flat('#000000') };
const TILES = 'https://tiles.openfreemap.org';

/** The built site, the fixtures and stand-ins for the textures and the map tiles; nothing reaches the network. */
async function serve(route) {
	const url = new URL(route.request().url());
	if (url.origin === SITE) return fromDisk(route, o.dist, url.pathname);
	const texture = url.pathname.match(/\/(day|night|mask)\.webp$/)?.[1];
	if (texture) return route.fulfill({ body: TEXTURES[texture], contentType: 'image/webp', headers: { 'Access-Control-Allow-Origin': '*' } });
	if (url.origin === TILES) {
		const headers = { 'Access-Control-Allow-Origin': '*' };
		if (url.pathname === '/planet') return route.fulfill({ json: { tilejson: '3.0.0', tiles: [`${TILES}/{z}/{x}/{y}.pbf`], minzoom: 0, maxzoom: 14 }, headers });
		return route.fulfill({ body: '', contentType: 'application/x-protobuf', headers });
	}
	if (url.host === 'data.scintille.app') return fromDisk(route, FIXTURES, url.pathname);
	return route.abort();
}

const browser = await chromium.launch({
	channel: 'chromium',
	...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
	args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 360, height: 720 }, deviceScaleFactor: 1 });
page.on('pageerror', (error) => console.error(error));
await page.context().route('**/*', serve);
await page.addInitScript((now) => {
	const shift = Date.parse(now) - Date.now();
	const real = Date.now.bind(Date);
	Date.now = () => real() + shift;
	window.addEventListener('globe:ready', (event) => { window.__app = event.detail; });
	// Keeps the last frame, to read what the canvas hands to the screen.
	const getContext = window.HTMLCanvasElement.prototype.getContext;
	window.HTMLCanvasElement.prototype.getContext = function (type, attributes) {
		return getContext.call(this, type, { ...attributes, preserveDrawingBuffer: true });
	};
}, NOW);
await page.goto(`${SITE}/?quality=low`);
await page.waitForFunction(() => window.__app?.debug.ring.size > 0 && document.querySelector('[data-intro]').hidden, null, { timeout: 20000 });
await page.waitForFunction((t) => window.__app.hasData(t), Date.parse(FLASHES[0].time) - 1000, { timeout: 30000 });
await page.addStyleTag({ content: 'body > *:not([data-globe-canvas], [data-globe-map]), .maplibregl-control-container { visibility: hidden !important; }' });

const frames = (count) => page.evaluate((n) => new Promise((resolve) => {
	const next = () => (n-- > 0 ? window.requestAnimationFrame(next) : resolve());
	next();
}), count);

/** The page with the scene frozen at `time`, once drawn. */
async function shootAt(time) {
	await page.evaluate((at) => window.__app.clock.seek(at), time);
	await frames(4);
	return page.screenshot();
}

/** Pixels of the canvas with more light than alpha. macOS drops that light on Retina screens, Chromium here shows it. */
const lostPixels = () => page.evaluate(() => {
	const gl = document.querySelector('canvas[data-globe-canvas], [data-globe-canvas] canvas').getContext('webgl2');
	const pixels = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
	gl.bindFramebuffer(gl.FRAMEBUFFER, null);
	gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
	let lost = 0;
	for (let i = 0; i < pixels.length; i += 4) if (Math.max(pixels[i], pixels[i + 1], pixels[i + 2]) > pixels[i + 3] + 2) lost++;
	return lost;
});

/** The same view just before the flash and while it flickers. */
async function shoot({ time, lat, lon }, { altitude, tilt }) {
	const start = Date.parse(time);
	await page.evaluate(([at, view]) => {
		const { clock, map } = window.__app;
		if (clock.mode !== 'replay') clock.replay(at);
		clock.pause();
		map.place(view);
	}, [start, { lat, lon, altitude, tilt }]);
	await page.waitForFunction((shown) => {
		const { map, cloudStatus } = window.__app;
		return map.shown() === shown && (!shown || map.loaded()) && cloudStatus().settled;
	}, altitude < 500, { timeout: 20000 });
	let dark = await shootAt(start - 10);
	for (let tries = 0; ; tries++) {
		const again = await shootAt(start - 10);
		if (again.equals(dark)) break;
		if (tries > 15) throw new Error(`${time} at ${altitude} km never settles`);
		dark = again;
	}
	return { dark, lit: await shootAt(start + AGE_MS), lost: await lostPixels() };
}

const linear = Float64Array.from({ length: 256 }, (_, v) => (v <= 10 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4));

/** Linear light added within `RADIUS_PX` of the centre, in fully white pixels. The brightest pixel alone misses faint glows. */
async function addedLight(lit, dark) {
	const [a, b] = await Promise.all([lit, dark].map((png) => sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true })));
	const { width, height } = a.info;
	let total = 0;
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			if (Math.hypot(x - width / 2, y - height / 2) > RADIUS_PX) continue;
			const k = (y * width + x) * 3;
			for (const [c, weight] of [0.2126, 0.7152, 0.0722].entries()) total += weight * (linear[a.data[k + c]] - linear[b.data[k + c]]);
		}
	}
	return total;
}

let failed = false;
for (const view of VIEWS) {
	for (const flash of FLASHES) {
		const { lit, dark, lost } = await shoot(flash, view);
		const light = await addedLight(lit, dark);
		const least = flash.light[view.name] * MIN_SHARE;
		const seen = light >= least && lost === 0;
		failed ||= !seen;
		console.log(`${seen ? 'ok  ' : 'FAIL'} ${view.name.padEnd(8)} ${flash.time} light ${light.toFixed(2)}, at least ${least.toFixed(2)}, ${lost} pixels lost on macOS`);
		if (o.out) {
			await mkdir(o.out, { recursive: true });
			const name = join(o.out, `${view.name}-${flash.time.replace(/\D/g, '')}`);
			await writeFile(`${name}-lit.png`, lit);
			await writeFile(`${name}-dark.png`, dark);
		}
	}
}
await browser.close();
if (failed) {
	console.error('Flashes are too faint to be seen, or brighter than their alpha. If the new look is wanted, update FLASHES in web/scripts/flash-check.mjs.');
	process.exitCode = 1;
}
