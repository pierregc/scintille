// Asks the built Worker for city pages in every case ADR 0046 lists. Runs after `pnpm build`.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { CITY_PATHS } from './countries.mjs';
import { countryWorker, readPage, weight } from './country-worker.mjs';

const worker = await countryWorker();
after(() => worker.close());

const page = (path) => readPage(worker, path);
const cacheControl = ({ headers }) => headers.get('cache-control');

test('tells a storm of last night in the HTML, with its map, its hours and its replay', async () => {
	const { headers, html, text } = await page('/es/live/ecuador/guayaquil/');
	assert.equal(cacheControl({ headers }), 'public, max-age=60');
	assert.match(headers.get('content-security-policy'), /default-src/);
	const clock = /\d\d:\d\d/.source;
	for (const part of [
		`Anoche en Guayaquil: 443 rayos vistos por satélite a menos de 25 km\\. El primero a las ${clock}, el último a las ${clock}\\.`,
		'Babahoyo .*Un punto por rayo',
		`Rayos por hora Máximo: 144, de ${clock} a ${clock}`,
		'A menos de 25 km A menos de 50 km Anoche 443 941 La noche anterior 14 48',
		'Ayer \\d+ de \\w+ 429 919',
		'Tormentas que pasaron .*sobre la ciudad',
		'Otras ciudades Machala Santo Domingo',
	]) assert.match(text, new RegExp(part));
	assert.match(html, /href="\/es\/\?time=[^"]+Z&(?:amp;|#38;)?view=-2\.196,-79\.886,250,0"/);
	assert.match(html, /href="\/es\/live\/ecuador\/"/);
	assert.match(html, /property="og:image" content="https:\/\/data\.scintille\.app\/cities\/guayaquil\.png"/);
	assert.doesNotMatch(html, /data\.scintille\.app[^"]*\?/, 'the edge blocks query strings on the data host');
	assert.match(text, /Descargar la imagen Noche del .* en Guayaquil: 443 rayos vistos por el satélite GOES-East .* Fuente: Scintille \(scintille\.app\), datos de NOAA\./);
	assert.doesNotMatch(html, / style=|hreflang="x-default"/);
});

test('puts the last lightning in the place of a calm night, or says there was none', async () => {
	const calm = await page('/pt/live/brazil/sao-paulo/');
	assert.match(calm.text, /Última noite em São Paulo: nenhum raio visto por satélite a menos de 25 km\. Últimos raios \d+ de \w+ 139 raios vistos/);
	assert.match(calm.html, /property="og:image" content="https:\/\/scintille\.app\/og-default\.png"/);
	assert.doesNotMatch(calm.text, /Baixar a imagem/);
	const never = await page('/pt/live/brazil/fortaleza/');
	assert.match(never.text, /Nenhum raio a menos de 25 km desde \d+ de \w+\./);
	assert.doesNotMatch(never.html, /\?time=|<figure/);
});

test('says when a night is still running, when a part of it is missing, and never "no lightning" while a satellite is down', async () => {
	const night = async (slug, change) => {
		const detail = worker.city(slug);
		await worker.putCity(slug, { ...detail, night: { ...detail.night, ...change } });
	};
	await night('durban', { end: new Date(Date.now() + 2 * 3_600_000).toISOString() });
	assert.match((await page('/live/south-africa/durban/')).text, /Tonight in Durban, until \d\d:00: 443 flashes/);
	await night('pretoria', { completeness: 0.5 });
	assert.match((await page('/live/south-africa/pretoria/')).text, /Last night in Pretoria: at least 443 flashes/);
	await night('bloemfontein', { completeness: 0, flashes: 0, within_50_km: 0, first: null, last: null, peak: null });
	const { text } = await page('/live/south-africa/bloemfontein/');
	assert.match(text, /Last night in Bloemfontein: no satellite data\./);
	assert.match(text, /Last night data missing data missing/);
	assert.doesNotMatch(text, /no lightning/i);
});

test('has one address per city: the others redirect to it or answer 404', async () => {
	for (const path of ['/live/ecuador/guayaquil/', '/fr/live/ecuador/guayaquil/', '/es/live/ecuador/guayaquil']) {
		const { status, headers } = await page(path);
		assert.equal(status, 301, path);
		assert.equal(headers.get('location'), '/es/live/ecuador/guayaquil/');
	}
	for (const path of ['/es/live/peru/guayaquil/', '/es/live/ecuador/atlantis/', '/xx/live/ecuador/guayaquil/', '/en/live/south-africa/durban/', '/live/atlantis/durban/']) {
		const answer = await page(path);
		assert.equal(answer.status, 404, path);
		assert.equal(cacheControl(answer), 'public, max-age=60');
	}
});

test('answers 503 without its file, or with that of another city, and keeps none of it', async () => {
	await worker.removeCity('salto');
	await worker.putCity('paysandu', worker.city('salto'));
	for (const slug of ['salto', 'paysandu']) {
		const answer = await page(`/es/live/uruguay/${slug}/`);
		assert.equal(answer.status, 503, slug);
		assert.equal(cacheControl(answer), 'no-store');
		assert.match(answer.text, /Las cifras no están disponibles por ahora\./);
	}
	for (const slug of ['salto', 'paysandu']) await worker.putCity(slug, worker.city(slug));
	assert.equal((await page('/es/live/uruguay/salto/')).status, 200);
});

test('weighs less than 60 kB without the fonts, with the fullest map', async () => {
	const detail = worker.city('rosario');
	const full = Array.from({ length: 1500 }, (_, i) => -((i * 7) % 599) - 1);
	await worker.putCity('rosario', { ...detail, map: { ...detail.map, east: full, north: full, minute: full.map((_, i) => Math.floor(i / 2.1)) } });
	const { status, html } = await page('/es/live/argentina/rosario/');
	assert.equal(status, 200);
	const total = await weight(html);
	assert.ok(total > 25_000 && total < 60_000, `${total} bytes`);
});

// Last: it fills the cache of the Worker.
test('answers for every city with a sentence of its own, and never counts strikes', async () => {
	const pages = await Promise.all(CITY_PATHS.map(page));
	const answers = pages.map(({ html }) => html.match(/<p class="answer"[^>]*>(.*?)<\/p>/)?.[1]);
	for (const [i, { status, text }] of pages.entries()) {
		assert.equal(status, 200, CITY_PATHS[i]);
		assert.ok(answers[i], CITY_PATHS[i]);
		assert.doesNotMatch(text, /strike|impact|undefined|NaN/i, CITY_PATHS[i]);
	}
	assert.equal(new Set(answers).size, CITY_PATHS.length);
});
