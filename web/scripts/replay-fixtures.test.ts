import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { allowDemo } from './replay-fixtures.mjs';

it('lets previews alone read the relief demo', () => {
	const headers = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');
	expect(headers).not.toContain('raw.githubusercontent.com');
	expect(allowDemo(headers)).toContain("connect-src 'self' https://raw.githubusercontent.com https://data.scintille.app");
});
