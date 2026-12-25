# 0043 · Site languages: one dictionary per language, carried by its page

- Status: accepted
- Date: 2026-12-25

## Context

Search engines offer a page in the language of the search only when that page exists. The interface
text was written in the components and scripts, in English. The site is static, its scripts are
shared by every page, and the home page must stay light ([#533](https://github.com/pierregc/scintille/issues/533)).
Other languages (#534) and one page per country (#90) come next.

## Options

- **A translation library** (i18next, Paraglide). Plurals and tooling included, but one more
  dependency for about 150 short texts, and a runtime or a build step to keep.
- **One build of the scripts per language.** No text to pass around, but every script downloaded
  again on a language change and a build time that grows with each language.
- **A typed dictionary per language, written as JSON in the page.** No dependency and the same
  scripts for all languages. The page grows by the text its scripts need, about 1.5 kB gzip.

## Decision

A typed dictionary per language in `web/src/i18n/`. `en.ts` is the reference: its shape is the
`Dictionary` type, so a missing or extra key fails `pnpm check`. The page writes the text its scripts
need as JSON, and they read it with `pageText()`: a visitor loads one language only.

- English stays at `/`, a language at `/<code>/`. No redirect and no banner: the visitor chooses.
- Dates, numbers and country names come from `Intl`. The globe code hands out codes and measures,
  the interface puts them into words.
- Place names stay as published, in English, apart from the country, known by its code.
- Methodology, Status and Privacy stay in English.

To add a language, add `web/src/i18n/<code>.ts`. The page, the language menu, `hreflang`, the
sitemap and the checks of `pnpm test:seo` follow from the files of that folder. To translate another page,
move it under `web/src/pages/[...lang]/` and give its English path to `BaseLayout` as `translated`.

## Consequences

- `pnpm test:seo` fails when the built page of another language still holds an English text. Words
  spelled the same in both go to its `SHARED` list, by language.
- Changing an English text means changing it in every language.
- Sea names, and the country of an offshore storm, show in English on every page: the catalog
  publishes no code for them.
