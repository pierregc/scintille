import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { countryRoute } from './countries.mjs';
import { changedOn, content, pageDates, sources } from './page-dates.mjs';

const repo = mkdtempSync(join(tmpdir(), 'page-dates-'));
const page = join(repo, 'pages', 'a.astro');
const today = '2026-12-25';

function git(args: string[], date = today) {
	const at = `${date}T12:00:00Z`;
	execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
		cwd: repo,
		stdio: 'ignore',
		env: { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at },
	});
}

function commit(text: string, date: string) {
	writeFileSync(page, text);
	git(['add', '.'], date);
	git(['commit', '-m', 'change'], date);
}

beforeAll(() => {
	mkdirSync(join(repo, 'pages'));
	git(['init', '-b', 'main']);
	commit('<p>One</p>', '2026-10-01');
	commit('<p>Two</p>', '2026-11-01');
	commit('<p>Two</p>\n<style>p { color: red; }</style>', '2026-12-01');
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe('page dates', () => {
	it('keeps the day of the last change of content, not of style', () => {
		expect(changedOn(page, today)).toBe('2026-11-01');
	});

	it('dates a merged change from its merge', () => {
		git(['checkout', '-b', 'work']);
		commit('<p>Three</p>', '2026-12-05');
		git(['checkout', 'main']);
		git(['merge', '--no-ff', '-m', 'merge', 'work'], '2026-12-08');
		expect(changedOn(page, today)).toBe('2026-12-08');
	});

	it('dates uncommitted content and new files today', () => {
		writeFileSync(page, '<p>Four</p>');
		expect(changedOn(page, today)).toBe(today);
		const fresh = join(repo, 'pages', 'b.astro');
		writeFileSync(fresh, '<p>New</p>');
		expect(changedOn(fresh, today)).toBe(today);
	});

	it('ignores styles, scripts, comments and spacing', () => {
		expect(content('<p>\n\tHi</p>\n<!-- x --><script>\nlet a;\n</script>\n<style>p {}</style>')).toBe('<p> Hi</p>');
	});

	it('follows components but not the shared layout', () => {
		const home = sources(join(import.meta.dirname, '..', 'src', 'pages', '[...lang]', 'index.astro')).map((path) => path.split('/').at(-1));
		expect(home).toContain('Hud.astro');
		expect(home).toContain('Hints.astro');
		expect(home).not.toContain('BaseLayout.astro');
	});

	// Git runs for each page and component.
	it('covers every page', { timeout: 30_000 }, () => {
		const dates = pageDates();
		for (const path of ['/', '/fr/', '/privacy/', '/methodology/', '/live/', '/fr/live/', countryRoute('/live/france/'), countryRoute('/fr/live/france/')]) expect(dates[path], path).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	});
});
