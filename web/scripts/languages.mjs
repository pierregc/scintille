import { readdirSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_LANG = 'en';

/** Codes of the site's languages, one file each in `src/i18n/`. */
export const LANGS = readdirSync(join(import.meta.dirname, '..', 'src', 'i18n')).flatMap((name) => name.match(/^([a-z]{2})\.ts$/)?.[1] ?? []);
