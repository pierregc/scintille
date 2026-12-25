import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import process from 'node:process';

const PAGES = join(import.meta.dirname, '..', 'src', 'pages');

function git(cwd, args) {
	try {
		return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, TZ: 'UTC' }, stdio: ['ignore', 'pipe', 'ignore'] });
	} catch {
		return '';
	}
}

/** What an .astro file says: its source without styles, scripts, comments and spacing. */
export function content(source) {
	return source.replace(/<(style|script)\b[\s\S]*?<\/\1>|<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ').trim();
}

/** A page and the components it is built from; the shared layout is left out. */
export function sources(file, seen = new Set()) {
	seen.add(file);
	for (const [, path] of readFileSync(file, 'utf8').matchAll(/^import .+ from '(\..+\.astro)';/gm)) {
		const next = resolve(dirname(file), path);
		if (!path.includes('/layouts/') && !seen.has(next)) sources(next, seen);
	}
	return [...seen];
}

/** Day the content of a file last changed on the current branch, a merge counting for its own day. */
export function changedOn(file, today = new Date().toISOString().slice(0, 10)) {
	const cwd = dirname(file);
	const name = basename(file);
	const commits = git(cwd, ['log', '--first-parent', '--format=%H %cd', '--date=format-local:%Y-%m-%d', '--', name]);
	let day = today;
	let current = content(readFileSync(file, 'utf8'));
	for (const line of commits.split('\n').filter(Boolean)) {
		const [sha, date] = line.split(' ');
		const before = content(git(cwd, ['show', `${sha}:./${name}`]));
		if (before !== current) break;
		day = date;
		current = before;
	}
	return day;
}

/** Day each page's content last changed, by path. */
export function pageDates() {
	return Object.fromEntries(
		readdirSync(PAGES, { recursive: true })
			.filter((path) => path.endsWith('.astro'))
			.map((path) => {
				const route = path.replace(/(^|\/)index\.astro$/, '$1').replace(/\.astro$/, '/');
				return [`/${route}`, sources(join(PAGES, path)).map((file) => changedOn(file)).sort().at(-1)];
			}),
	);
}
