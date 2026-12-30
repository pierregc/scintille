# 0046 · City pages: a few cities, one language each, one address for good

- Status: accepted
- Date: 2026-12-30

## Context

People search "how many flashes last night in Guayaquil", not "lightning in Ecuador". The local press
answers the morning after, by hand, from the same satellites. The country pages cannot: a night over a
city is lost in the total of its country.

- The figures of the press and ours agree: 2,160 flashes over Lambayeque against 2,155 to 2,181 in our
  archive.
- 31,600 places have 15,000 people or more. Most would have an empty page most nights, in six
  languages, which search engines treat as thin content.
- Silver keeps 21 days. A figure nobody counted in time is lost.
- Everything must stay in the free tiers.

## Options

- **A page for every city, in six languages.** 190,000 addresses for a site of 1,000 pages, nearly all
  calm. Rejected.
- **A page per city and date.** Each night has its address, and the site grows for ever with pages
  nobody opens after a week. Rejected.
- **A block inside the country page only.** No new address, but no title says the name of the city.
  Done as well, for the five cities a night touched most.
- **A few cities, one page each, always the last night** (chosen).

## Decision

- **26 cities**, in `cities.json`, shared by the pipeline and the site: in Ecuador, Peru, Argentina,
  Uruguay, Paraguay, Brazil and South Africa. The storm season is on there, GOES-East or MTG LI see
  them well, and people search for storms in their language.
- **One language per city**, that of its country. The same address in another language redirects to it.
- **One address for good**, `/es/live/ecuador/guayaquil/`. The page always shows the last night. On a
  calm one it shows the last lightning instead, so it always has something true to say.
- **Within 25 km**, as someone there sees or hears it, with the count within 50 km beside it. The
  satellites place a flash within about 10 km: the limits of a town would mean nothing.
- **Nights from 18:00 to 06:00**, days from midnight to midnight, on the local clock.
- **Counts are kept for good, flashes for 32 days.** `gold/city_hourly` counts around every place of
  15,000 people or more, about 0.05 GB a year, so a city added later has its past.
  `gold/city_flashes` keeps the flashes of the 26 cities for their maps, and `gold/storm_passages` the
  storms that came within 25 km of them, also for good.
- **One file per city, every hour**, even when nothing changed: `until` tells the page how fresh its
  figures are. 624 writes a day out of 33,000 free ones.
- **A picture and a sentence to take away.** The night as an image of 1200 by 630 pixels, and one
  sentence with its count, its hours and its source, both made to be quoted. The image is drawn by the
  pipeline, not by the Worker: the free plan gives a page 10 ms of CPU, and the picture takes 200.
  One stable address per city, replaced by the next night with lightning: nothing piles up.

More cities, or more languages, wait for the results of these: a decision at the end of March 2027.

## Consequences

- The satellite counts flashes, ground networks count strikes: their figures are often twice as high.
  The page says so.
- The map of a page is drawn in the page, as SVG, on shapes prepared once per city in `city_maps.json`
  (Natural Earth and GeoNames, 1 to 2 kB each): no map service, no script.
- A page is rendered like a country page ([ADR 0005](0005-hosting-and-dynamic-pages.md)): 5 minutes at
  the edge, one R2 read when it is not there, 404 for an unknown city, 503 without its file.
- Adding a city means one line in `cities.json` and a run of
  `scintille_pipelines.geodata.build --cities`. Its map covers the days silver still has, its counts
  every day since December 2026.
- A slug never changes: it is an address others link to.
- 200 cities would take 4,800 writes a day, still in the free tier.
