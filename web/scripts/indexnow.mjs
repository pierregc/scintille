// Tells search engines (indexnow.org) which pages a deploy changed, from the sitemaps before and after it.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const HOST = 'scintille.app';
const ENDPOINT = 'https://api.indexnow.org/indexnow';
const KEY_FILE = 'indexnow.txt';

function lastmods(xml) {
	if (!xml.includes('<urlset')) throw new Error('not a sitemap');
	return new Map([...xml.matchAll(/<url>.*?<\/url>/gs)].map(([url]) => [
		url.match(/<loc>(.*?)<\/loc>/)?.[1],
		url.match(/<lastmod>(.*?)<\/lastmod>/)?.[1],
	]));
}

/** Pages that are new or whose `lastmod` moved. */
export function changedPages(before, after) {
	const old = lastmods(before);
	return [...lastmods(after)].filter(([url, day]) => !old.has(url) || old.get(url) !== day).map(([url]) => url);
}

export function submission(urls, key) {
	return { host: HOST, key, keyLocation: `https://${HOST}/${KEY_FILE}`, urlList: urls };
}

async function main([beforePath, afterPath]) {
	const [before, after] = await Promise.all([readFile(beforePath, 'utf8'), readFile(afterPath, 'utf8')]);
	const urls = changedPages(before, after);
	if (urls.length === 0) return console.log('No page changed.');
	const key = (await readFile(join(import.meta.dirname, '..', 'public', KEY_FILE), 'utf8')).trim();
	const response = await fetch(ENDPOINT, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
		body: JSON.stringify(submission(urls, key)),
	});
	console.log(`Sent ${urls.join(', ')}`);
	console.log(`IndexNow answered ${response.status} ${response.statusText} ${await response.text()}`);
	if (!response.ok) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main(process.argv.slice(2));
