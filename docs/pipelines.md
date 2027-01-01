# Pipelines

Batch work runs in Dagster, in the `scintille_pipelines` code location
(`data/packages/scintille-pipelines`), per [ADR 0006](adr/0006-data-architecture.md).

## Run locally

```sh
docker compose up -d --wait lakekeeper && docker compose run --rm lake-init
cd data
uv run scintille-lake migrate
uv run dagster dev -m scintille_pipelines.definitions
```

Without `DAGSTER_HOME`, `dagster dev` keeps its state in a temporary folder. To use Postgres as in
production, point `DAGSTER_HOME` at `data/packages/scintille-pipelines/dagster_home` and set
`DAGSTER_POSTGRES_URL` (locally `postgresql+psycopg2://postgres:postgres@localhost:55432/scintille`).
Dagster's storage needs the `psycopg2` driver named in the URL: with psycopg 3, the SQLAlchemy 2.1
default for `postgresql://`, every event write fails on `NOTIFY` and runs never start (#271).

## Contents

| Kind | Name | What it does |
|---|---|---|
| External asset | `raw/glm_files`, `bronze/ingest_log`, `reference/countries` | Written outside Dagster, declared for lineage |
| Asset | `gold/flash_stats_hourly` | Flashes per hour, source and 1° cell |
| Asset | `gold/flash_grid_hourly` | Flashes per hour, source and 0.1° cell, each flash once, kept for good ([below](#local-memory)) |
| Asset | `gold/source_sla_daily` | Per source and day: files against expected, completeness, latency p50/p95 |
| Asset | `gold/region_daily` | Flashes per country, source and day (Natural Earth borders) |
| Asset | `feeds/daily_stats` | Publishes `stats/daily/<day>.json` to R2 from the gold tables |
| Asset checks | `unique`, `not_null`, `accepted_ranges`, `relationships` | On each gold asset, blocking: a failed check fails the run |
| Job | `daily_gold` | The gold assets and the feed, one daily partition rebuilt whole |
| Asset | `gold/storm_cells` | Flashes clustered into storm cells, hourly partitions with an overlap ([below](#storm-cells)) |
| Asset check | `valid_cells` | Blocking: unique ids, at least `min_pts` flashes, last flash inside the window |
| Asset | `gold/storm_tracks` | Each cell linked to a storm, one hourly window after the other ([below](#storm-tracking)) |
| Asset check | `valid_tracks` | Blocking: every cell once, at most one cell per storm and window |
| Asset | `gold/storms` | One row per storm with its track, rebuilt for the storms active in the hours |
| Asset check | `valid_storms` | Blocking: unique ids, one track point per step, positive flash counts |
| Asset | `gold/storm_levels` | Intensity level of each storm, updated while it is active ([below](#storm-levels)) |
| Asset check | `valid_levels` | Blocking: one level per storm, within the rule, from positive counts |
| Asset | `gold/storm_names` | Place name and slug of each new storm, from embedded open data ([below](#storm-names)) |
| Asset check | `unique_slugs` | Blocking: one name per storm, no slug used twice |
| Asset | `gold/region_hourly` | Flashes per UTC hour, country and source, each flash once ([below](#lightning-per-country)) |
| Asset check | `valid_regions` | Blocking: one row per key, known country, positive count |
| Asset | `gold/city_hourly` | Flashes within 25 and 50 km of every city of 15,000 people or more, per UTC hour ([below](#lightning-around-cities)) |
| Asset check | `valid_cities` | Blocking: one row per key, known city, quarters that add up |
| Asset | `gold/source_hourly` | Flashes per UTC hour and satellite, by ten minutes: tells an outage from a calm night |
| Asset | `gold/city_flashes` | Time and place of the flashes within 60 km of the cities with a page, for 32 days |
| Asset | `gold/storm_passages` | Storms whose outline came within 25 km of a city with a page, per hour |
| Asset check | `valid_sources` | Blocking: one row per key, known source, slots that add up |
| Asset | `feeds/region_index` | Publishes `regions/index.json` to R2: last hour, last 24 hours and today per country |
| Asset | `feeds/region_nights` | Publishes `regions/nights.json` to R2: last night of each country and the cities it touched most |
| Asset | `feeds/cities` | Publishes `cities/<slug>.json` to R2: last night, today and 30 local days around each city with a page |
| Asset | `feeds/regions` | Publishes the `regions/<CC>.json` that changed to R2: 30 closed local days, latest and biggest storms |
| Schedule | `hourly_regions_schedule` | Minute 30 UTC: counts the finished hour and the ones that received late flashes, then the index and the nights |
| Schedule | `region_files_schedule` | Minute 52 UTC: the country files, a local day closing every hour somewhere |
| Asset | `feeds/cyclones` | Publishes `cyclones/tracks.json` to R2: tropical cyclone tracks from NCEP TC vitals, 60 days ([ADR 0040](adr/0040-tropical-cyclones.md)) |
| Schedule | `hourly_cyclones_schedule` | Minute 50 UTC: reads the last four advisory cycles, rewrites the feed only when it changed |
| Schedule | `daily_gold_schedule` | Yesterday's partition at 01:30 UTC |
| Schedule | `silver_retention_schedule` | 03:40 UTC: drops silver days older than 21 days; gold and the catalog stay |
| Schedule | `storm_compaction_schedule` | 04:05 UTC: merges the files of each closed day of the storm tables into one, since the catalog reads their whole history every hour |
| Asset check | `lake_file_sizes` | Daily, warn: closed day partitions of the last 7 days (ended at least 24 h ago) are one file or average 64 to 512 MB per file; reports file count and average size per table |
| Asset check | `lake_orphan_inventory` | Weekly (Sunday 03:00 UTC), warn: unreferenced files per table, never deleted ([lakehouse](lakehouse.md#maintenance)) |
| Sensor | `silver_changed` | Rebuilds the open UTC day at most hourly when `silver.flashes` gets a new snapshot (`daily` has `end_offset=1`) |
| Sensor | `flash_grid_gaps` | Hourly: requests the closed days `gold/flash_grid_hourly` misses, while silver still has them |
| Sensor | `alert_on_failure` | Posts each failed run to `SCINTILLE_ALERT_WEBHOOK` when set |
| Sensor | `ops_status` | Every minute: status for metrics.json and the `pipelines` heartbeat ([operations](operations.md#pipelines)) |

## Gold models

Each model is one SQL file in `scintille_pipelines/gold/sql/`, run by one daily-partitioned asset:
DuckDB reads silver and bronze through the Iceberg catalog (`lake.silver.flashes`), and the day is
replaced in the gold table in one PyIceberg commit. Upstream tables are `{placeholders}` in the SQL
and dependencies are asset deps, so a later move to dbt is mechanical. Checks are SQL selecting the
failing rows, like dbt generic tests. Gold tables are merge-on-read (`gold_table()`).

On the pinned versions, DuckDB `INSERT` and `DELETE` work on a partitioned merge-on-read gold table
(`test_duckdb_write_path_on_a_partitioned_gold_table`, `-m lake`). Writes still go through one
PyIceberg overwrite per day: a single atomic commit, the same path as silver backfills, and testable
on the SQLite catalog. `region_daily` downloads Natural Earth admin-0 countries
once (pinned checksum, cached in `SCINTILLE_CACHE_DIR`, the `cache` volume in compose) and needs DuckDB's `spatial` extension.

### Local memory

`gold/flash_grid_hourly` is what is left of where lightning fell once silver drops a day (21 days): the
count per UTC hour, source and 0.1° cell, about 11 km. Cell `n` covers `[n / 10, (n + 1) / 10)`
degrees. A flash another satellite sees better is left out, as in the figures per country. `source`
stays, so the defect of one satellite can be removed later. On five days of December 2026: 120,000 to
170,000 rows and 0.3 to 0.4 MB a day, about 0.13 GB a year.

A gold run on a day silver no longer has fails instead of emptying it.

## Storm cells

`gold/storm_cells` runs ST-DBSCAN over `silver.flashes`, all sources together: two flashes are
neighbours when they are within `eps_km` on the sphere and `eps_minutes` in time, and a flash with at
least `min_pts` neighbours (itself included) is a core flash. Clusters below `min_pts` flashes are
dropped as noise.

- **Windows.** Partition `H` clusters the flashes of `[H - overlap, H + 1 h)` and keeps the cells with
  at least one flash in `[H, H + 1 h)`. A cell crossing the hour therefore appears in both windows,
  which is what [storm tracking](#storm-tracking) links. `flash_count` summed over windows double
  counts the overlap; `hour_flash_count` (flashes in the window's own hour) does not. A storm still
  active at `H - overlap` starts at that edge: its `t_start` is not a birth.
- **Rows.** One row per cell and window: `cell_id` (window and earliest flash, by time then id),
  window, first and last flash, flash count, centroid, bbox (`west > east` crosses 180°), convex hull
  as WKT with its area, sources, and the parameters used. Bbox and time range are the query bounds
  of the cell's flashes. `minute_counts` holds the in-hour flashes per source and minute, for
  [storm levels](#storm-levels).
- **Writes.** Each run overwrites its hours. Backfills run 6 hours per run, like every storm asset,
  and the `storm-cells` pool keeps one run at a time.
- **Parameters** (run config, defaults below), tuned on GLM data of 2026-10-08 (2.5 M flashes) in
  three contrasted regions: a subtropical mesoscale convective system over Argentina and Uruguay,
  scattered tropical cells over the Andes and the Amazon, and coastal cells off Mexico.

| Parameter | Default | Note |
|---|---|---|
| `eps_km` | 10 | About the size of a convective core |
| `eps_minutes` | 10 | Keeps a cell moving at 60 km/h connected |
| `min_pts` | 10 | 5 chained neighbouring cells into one; 15 left more flashes as noise |
| `overlap_minutes` | 30 | At least `eps_minutes`, so a cell crossing the hour stays whole in the next window |
| `hotspot_min_flashes`, `hotspot_min_hours` | 2000, 12 | Busy hot spots, over 24 h ([data quality](data-quality.md#fixed-hot-spots)) |
| `hotspot_pixel_days`, `hotspot_pixel_min_days`, `hotspot_pixel_min_flashes`, `hotspot_pixel_min_hours`, `hotspot_pixel_spread_km`, `hotspot_pixel_tight_km` | 3, 2, 300, 3, 1.0, 0.5 | Tight (last 24 h) and stuck (multi-day) pixels |
| `hotspot_radius_km` | 10 | Flashes dropped around each hot spot |

That day takes about 40 s end to end for 24 hourly windows in a single run.

## Storm tracking

`gold/storm_tracks` links the cells of hour `H` to the storms of hour `H - 1`, read back from its own
previous partition (a self-dependency), so storms carry over hours and days.

- **Link.** A cell continues a cell of the previous window when it starts at most `max_gap_minutes`
  after that one ends, and their convex hulls intersect or the discs with the hulls' areas overlap
  once the earlier cell may have moved at `max_speed_kmh` during the gap. A cell crossing the hour
  is in both windows, so it overlaps itself. A storm with no linked cell in a window ends there, so
  `max_gap_minutes` only bridges gaps inside the overlap, and a cell falling under `min_pts` for one
  window splits the storm in two.
- **Splits and merges.** Candidate pairs are taken by decreasing combined flash count, each storm
  and each cell at most once: the main branch keeps the storm. A cell split off starts a new storm
  with `split_from`; storms merged into a cell end there and are listed in its `merged`.
- **Ids.** A storm takes the `cell_id` of its first cell, so ids are stable while the cells are.
  Re-running an hour can change the storms of the later hours, which Dagster then shows as stale.
- **Rows.** `gold/storm_tracks` has one row per cell (step): storm id and start, the cell's time
  range, counts, centroid, bbox and hull (query bounds of its flashes). `gold/storms` has one row
  per storm: time range, steps, flash count (sum of `hour_flash_count`, each flash once), largest
  cell, flash-weighted centroid, bbox, sources, and the track (centroid per step at the middle of the
  cell's time range). `closed` is set once a later hour has been tracked without the storm.
- **Writes.** Tracks overwrite their hours. Storms are rebuilt from the tracks for every storm that
  started at or after the earliest start among the storms active in the run's hours or the hour
  before, so the run is idempotent. Backfills run 6 hours per run and the `storm-tracks` pool keeps
  one run at a time, since each hour needs the previous one. A run fails when the hour before it was
  never tracked; `new_chain` starts storms from scratch instead.

| Parameter | Default | Note |
|---|---|---|
| `max_speed_kmh` | 100 | Only matters across a gap; cells crossing the hour overlap in space |
| `max_gap_minutes` | 30 | The overlap of the cell windows |

On GLM data of 2026-10-08 (9,791 cells), tracking takes about 13 s for the day in a single run and
gives 5,524 storms, 903 of them over three hours or more; every clustered flash is counted once.

## Storm levels

`gold/storm_levels` gives each storm an intensity level for the public, as analysed in
[ADR 0009](adr/0009-storm-intensity-levels.md). The defaults are the accepted thresholds; its
variants remain a run config change, with no code change.

- **One satellite.** Where the GLM East and West views overlap, most flashes are in silver twice.
  Per storm, the flashes per source and minute are summed from the `minute_counts` of its cells;
  each source gets `flashes` (its total) and `peak_rate` (its busiest minute), and the source with
  the highest score is kept as `level_source`. With `count: all_sources`, sources are summed
  instead, for flashes already deduplicated upstream (for example by dropping silver rows flagged
  `outside-owner-zone` before counting the cells).
- **Score and level.** `flashes_x_peak` scores `sqrt(flashes × peak_rate)`, `flashes` scores the
  count alone. A storm is at level `k + 1` once its score reaches the `k`-th threshold; levels start
  at 1 and `level_name` comes from `names`. `level_rule` records the score, count and thresholds.
- **Live storms.** Both measures only grow with each hour, so a level rises and never drops. As a
  guard against re-run hours, a storm that was still active keeps its previous level when the new
  score is lower under the same `level_rule`. A rule change recomputes every storm it touches.
- **Writes.** Same range as `gold/storms` (every storm since the earliest start among the active
  ones), overwritten, so runs are idempotent. Cells written before `minute_counts` existed give no
  level until their hours are re-materialized; the run metadata counts them as `unclassified`.

| Option | `score` | `thresholds` | `names` |
|---|---|---|---|
| Accepted (default) | `flashes_x_peak` | 8, 25, 120, 450 | Light, Moderate, Strong, Intense, Exceptional |
| Variant A | `flashes_x_peak` | 10, 50, 450 | Light, Moderate, Strong, Exceptional |
| Variant B | `flashes` | 25, 100, 750, 4000 | Light, Moderate, Strong, Intense, Exceptional |

`count` defaults to `best_source`. Over the 29 days of the ADR (159,412 closed storms), the defaults
give 50.5 %, 29.7 %, 15.1 %, 3.8 % and 1.0 % from Light to Exceptional, within 30 storms per level
of the ADR table.

## Storm names

`gold/storm_names` names each storm once, the first time `gold/storms` has it, from its
flash-weighted centroid at that time. Rows are only appended, so a name and its slug never change,
and re-running an hour is a no-op. The name describes where the storm started, even if it drifts
later. If storms are rebuilt and a `storm_id` disappears, its name stays; the run metadata counts
these `orphans` among the storms starting in its hours. Lookups are offline, against reference data embedded in the
package (`scintille_pipelines/geodata/`, about 1.5 MB).

- **Land** (inside a Natural Earth country): the most notable GeoNames city of the same country
  within 50 km (a city 10 times larger wins when it is at most 20 km further), with its admin-1
  region: "Ajaccio, Corsica, France". Further than that, the region of the nearest city of the
  country within 200 km ("Amazonas, Brazil"), else the country.
- **Offshore**: the smallest Natural Earth marine area containing the point (the nearest one in the
  rare gaps), and a city of any country within 40 km: "Mediterranean Sea, off Nice, France". Further
  out, the sea alone: "Gulf of Mexico", "North Atlantic Ocean".
- **Columns.** `name` is the short name (city, region, country or sea), `label` the full one;
  `place`, `region`, `country_code` (ISO 3166-1 alpha-2, as in `gold.region_daily`, land only),
  `country_name`, `sea` and `offshore` are kept for pages and regional aggregates, with `geodata`, the
  reference data version.
- **Slugs.** `YYYY-MM-DD-<name>` (UTC day of the first flash, ASCII, at most 60 characters for the
  name), `YYYY-MM-DD-off-<city>` off a coast, then `-2`, `-3`… in order of first flash when taken.

On the storms of 2026-10-08 (4,774), naming takes 0.2 s: 1,406 near a city, 1,502 by region, 247 by
country, 103 off a coast and 1,516 by sea. Open oceans give long suffix series (555 storms in the
North Pacific Ocean that day), mostly small storms.

### Reference data

| File | Source | License |
|---|---|---|
| `countries.geojson.gz` | [Natural Earth](https://www.naturalearthdata.com/) v5.1.2, 1:50m admin-0 countries (same file and checksum as `gold.region_daily`) | Public domain |
| `territories.geojson.gz` | Natural Earth v5.1.2, 1:50m admin-0 countries and map units: France without its overseas parts, French Guiana, Guadeloupe, Martinique, Mayotte, Réunion, Somalia with Somaliland, Cyprus with its north. They replace the borders of the same codes for [figures per country](#lightning-per-country); storm names keep the file above | Public domain |
| `marine.geojson.gz` | Natural Earth v5.1.2, 1:10m marine areas (oceans, seas, gulfs, bays, straits…) | Public domain |
| `places.tsv.gz` | [GeoNames](https://www.geonames.org/) `cities15000` and `admin1CodesASCII` | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/): credit GeoNames wherever the names are shown |

Coordinates are rounded to 0.001°. `manifest.json` records each source's URL and checksum; Natural
Earth checksums are pinned, GeoNames dumps change daily, so the snapshot date is the version.
The ids and time zones of the places were added on 2026-12-30 from a later GeoNames dump, matched by name
and position; 139 places have none and are left out of [city counts](#lightning-around-cities).
Rebuild with `uv run python -m scintille_pipelines.geodata.build` from `data/`. With `--countries` it
only rebuilds `territories.geojson.gz` and `countries.json`, the list of countries shared with the
site; do it after a change of `SATELLITES` in the ownership mask. Slugs already published are kept.
With `--cities` it only rebuilds `city_maps.json`, the still maps of the [city pages](adr/0046-city-pages.md)
(coast, rivers, borders from Natural Earth 10m, towns from `places.tsv.gz`); do it after a change of
`cities.json`.

## Resources

All configuration comes from the environment; a variable that is set is passed as a Dagster `EnvVar`,
so its value never shows in the UI or the logs. Unset variables fall back to the local stack.

| Resource | Variables |
|---|---|
| `lake` | `SCINTILLE_LAKE_URI`, `SCINTILLE_LAKE_WAREHOUSE`, `SCINTILLE_LAKE_TOKEN` ([lakehouse](lakehouse.md)) |
| `postgres` | `SCINTILLE_POSTGRES_DSN`; the per-partition advisory locks shared with `lake-writer` and backfills are in `scintille_lake.locks` |
| `r2` | `SCINTILLE_R2_ENDPOINT`, `SCINTILLE_R2_BUCKET`, `SCINTILLE_R2_ACCESS_KEY_ID`, `SCINTILLE_R2_SECRET_ACCESS_KEY` |

## Tests

`uv run pytest` materializes the gold assets and the feed in-process on a SQLite catalog and an
in-memory bucket. `uv run pytest -m lake` materializes them against the local Lakekeeper and S3
store, probes the DuckDB write path, tests the Postgres lock and runs a job on Dagster's Postgres storage; the `lake` job of the manual `images` workflow runs the second.

## Storm catalog publication

`feeds/storm_catalog` exports `storms/<slug>.json`, immutable replay chunks, and zero-based index
pages of 50 summaries. `hourly_storm_catalog` materializes its upstream storm assets;
`storm_catalog_schedule` runs at minute 35 UTC, after the hourly clouds frame, and is **stopped by
default**. It requests the hours
after the last published one, up to the previous hour, at most 6 per run, and skips while a catalog
run is queued or running: a failed hour is caught up at the next tick. Each step retries 3 times
(30 s, then exponential), and run monitoring fails a run still going after an hour, such as one
orphaned by a deploy, which frees the `storm-tracks` pool.
A storm starting at the beginning of an hour therefore reaches publication after 95 minutes when
silver is available and the run succeeds, within the two-hour target.

Classification (#183/#72) is on main and ADR 0009 is accepted. Before activation, materialize
missing historical `minute_counts` and levels, and bootstrap tracking sequentially
through the hour before the schedule's first run. The publisher requires a name and persisted
classification for every indexed storm; it never supplies classification defaults. A missing
upstream partition stops the run rather than silently starting a new storm chain. The schedule
catches up 5 hours per hour; after a long outage, a job backfill from the first missing hour is
faster, 6 hours per run in order.

Replay uses event-time hour chunks of at most 65,536 flashes, encoded with the live SCNT layout.
Metadata is at most 256 KiB. An oversized export is logged and skipped, retaining its previous
detail and summary when available.
The current extraction selects each track step's spatial bounds from its cell's first flash, which
may fall in the overlap before the hour, to the end of the hour, and deduplicates flash ids. `replay.selection = "track-bounds"` explicitly permits unrelated nearby flashes; its
count is distinct from classified `storm.flashes`. It is not an exact cell membership export.
No archive cloud manifest exists yet; historical cloud frame discovery remains #79's prerequisite.

All replay chunks are written before their metadata, then all detail files before index pages. A durable published-slug ledger avoids fetching every archived detail on each run. Old detail and
chunk files are retained, so an
interrupted update leaves old references readable. This job does not remove orphaned files.
Indexes are rebuilt over the full catalog in the batch pipeline; a web request only reads the
requested page.

`SCINTILLE_PURGE_TOKEN` and `SCINTILLE_CF_ZONE_ID` enable batched cache tag purges. Changed closed
storms queue `storm:<slug>`, affected `region:<CC>` tags and `storms-index` before detail writes.
Pending tags are stored oldest first in `_pipeline/storms/purge.json` in the feed bucket, which the
edge refuses to serve. A failed purge leaves the queue intact and does not fail publication. One
batch of at most 100 tags is attempted per hourly run; the remainder retries next run, below the
Free request limit. The queue keeps the newest 2,400 tags, a day of batches, since closed storm
pages leave the edge cache after a day. Without credentials nothing is queued and the file is emptied.

Only storms of level 3 (Strong) and above are published: about a quarter of the storms and nine
tenths of the flashes. Smaller storms are still detected and tracked, since large storms start small.
Historical bootstrap exports at most 100 previously unpublished storms per run, oldest first.
Storms touched in the current and previous hour always take priority and are not counted against
that cap. The public index includes only storms whose detail exists; history drains incrementally.
Invalid exports are logged and counted in run metadata. Oversized or invalid updates retain their
previous public detail and summary; invalid new storms stay out of the index.

After the index, `storms/highlights.json` lists a few published storms worth replaying. DuckDB runs
[`sql/storm_highlights.sql`](../data/packages/scintille-pipelines/src/scintille_pipelines/sql/storm_highlights.sql)
over the published snapshot, with windows relative to the latest observation. Only storms with at
least 1,000 flashes over at least an hour qualify. A storm ranks by its ADR 0009 score, times a
duration factor (`min(2, sqrt(hours / 2))`), an extent factor (`(max_area_km2 / 2000)^0.25` clamped
to 0.5..1.5), 0.8 offshore and 1.25 at night (sun below -6° at its centroid and midpoint). Slots, in
order, show their winner: the last 24 hours, the last 7 days, one per broad area over 24 hours (the
Americas, Europe, Africa, Asia, split by centroid longitude and latitude), then the longest, most
intense (peak per minute) and largest of the week, and the most flashes among storms that lasted
3 hours with every track point within 40 km of their centroid. A storm already shown keeps its
first title and the slot is left out, so no title goes to a runner up. Each summary carries
`distance_km`, the length of its centroid track. Each highlight carries the one `metric` its card
shows: the record itself (duration, peak per minute, largest cell area, flashes when stationary), or
for the day, week and area winners whichever of flashes, countries crossed (3 or more, from the
track centroids), distance and duration ranks best among the storms they were compared with.
A failure keeps the previous file; the site falls back to the biggest storms of the first index pages while none exists.

The remaining deployment prerequisites, schedule decision and dated evidence for #74 are tracked
in [storm publication acceptance](qa/storm-publication-acceptance.md). Source defaults and unit
tests do not establish production schedule state or measured publication freshness.

## Lightning per country

`gold/region_hourly` feeds the country pages ([contract](data-contract.md#lightning-per-country)). It
replaces nothing: `gold/region_daily` counts a flash once per satellite that saw it, and its old days
cannot be rebuilt.

- **Hours read.** Each run reads the silver files added since the snapshot of the last one, from
  their column statistics only, to find the hours that received flashes, then counts these hours and
  the ones finished since. Compaction adds no row, so it triggers nothing. The first run counts every
  day silver has, and so does a run whose last snapshot silver no longer knows. The snapshot, the
  hours counted and the last flash of each satellite are in the summary of the table's snapshot.
  Manifests written before the first hour to count are left unread, since a flash is never in silver
  before it happens.
- **Borders.** Flashes are matched with prepared shapely polygons, after a cut on each bounding box:
  0.14 s for 400,000 flashes, 15 times faster than a tree query, with no DuckDB extension to load.
- **Writes.** One commit per run rewrites the month, about 100,000 rows in one file, so 30 days are
  read from two files.
- **Country files.** The state in `_pipeline/regions/state.json` holds a digest of each file, the
  storms that can still enter a list, and the start of the oldest storm that may still change. A run
  reads the index pages and `gold/storms` from there on, places each finished storm by its centre and
  writes the files whose digest changed. Completeness comes from `gold/source_sla_daily`, final after
  01:30; days older than two are kept in the state.
- **Local days.** Counts stay per UTC hour, and `local_time.py` finds where each day and night starts
  and ends on the clock of the country, clock changes included.
- **Rebuild.** `rebuild: true` in the run config counts every hour of silver again (`region_hourly`,
  after a change of borders) or reads the 60 days of storms again (`regions`, after a new storm
  chain).

R2 requests of a day, HEAD included. The first two lines were counted by a local S3 server on a simulated
day, with a silver commit every 6 minutes; `metadata.json` is left out, since the R2 catalog serves it.
The others are estimates: the two tables below read and write like `region_hourly`, and at the end of
December 2026 storms end in 260 pairs of country and hour a day.

| Job | Runs | Reads | Writes |
|---|---|---|---|
| `region_hourly` and the index | 24 | 4,345 | 387 |
| `region_files`, every 3 hours until December 2026 | 8 | 1,252 | 837 |
| `region_files`, every hour | 24 | 3,800 | 800 |
| `city_hourly`, `source_hourly` and the nights | 24 | 8,700 | 750 |
| `city_flashes`, the city files and their pictures | 24 | 6,500 | 1,030 |
| Total | 48 | 23,300 | 2,900 |
| Free tier, per day | | 330,000 | 33,000 |

The first run of a table, which counts the 21 days of silver, reads about 2,800 objects once.

### Lightning around cities

`gold/city_hourly` answers "how much lightning fell near this city last night" for the 31,600 places of
`places.tsv.gz` that have a GeoNames id. It is kept for good, so a city shown on the site for the first
time already has its past.

- **Counts.** Per UTC hour and city: flashes within 25 km, as someone there sees or hears them, and
  within 50 km; those within 25 km by quarter hour, with the first and the last. A city without
  lightning has no row. Each flash counts once, for the satellite with the best view.
- **Distances** come from a k-d tree of the flashes and one of the cities, in three dimensions: 1.6 s
  for the 2.2 million flashes of a day.
- **Size.** 13,000 to 16,000 rows and 0.15 MB a day in December 2026, about 0.05 GB a year.
- **Outages.** `gold/source_hourly` counts the flashes of each satellite by ten minutes, anywhere on
  Earth. From 10 to 30 December 2026 the calmest slot of a satellite has 13 flashes, and the only empty
  ones are MTG LI products that never came: an empty slot means that nothing was received. It is known
  within the hour, while `gold/source_sla_daily` waits for the end of the UTC day.
- **Shared code.** `hourly_table.py` counts again only the hours that changed, like `region_hourly`, for
  any table with one row per hour and key.
- **Cities with a page.** `feeds/cities` reads the last 32 days of `gold/city_hourly` for the cities of
  `cities.json` and writes one file each. `gold/city_flashes` keeps the flashes themselves for their
  maps: 45,000 rows a day in December 2026, dropped after 32 days, about 15 MB in all. When the list of
  cities changes, the next run counts every hour silver still has again, so a new city has the map of
  its past nights at once.
- **Storms over a city.** A storm keeps the name of the place where it was born: the one that passed 8 km
  from Rosario on 22 December 2026 is called Las Varillas, 252 km away. `gold/storm_passages` measures,
  for each hour of `gold/storm_tracks`, the distance from the outline of each storm to the cities with a
  page, and keeps those within 25 km. Each run reads the hours tracked since the last one, a few files,
  or all of them when the list of cities changes. The city files list the ones that are over and have a
  public replay.
- **Picture of a night.** Once a night with lightning is over, and complete, `city_picture.py` draws it
  with Pillow: 1200 by 630 pixels, about 90 kB, at `cities/<slug>.png` ([ADR 0046](adr/0046-city-pages.md)).
  It is drawn again only if late data changes its count, so a city takes about one write a day, and one
  read an hour to know what is there. A picture that fails is logged and left out: the figures go out without it.
  The typefaces are those of the site, in `fonts/` with their license.

## Active storms

`active-storms` (`scintille-active-storms`, outside Dagster) rewrites `storms/active.json` every
5 minutes ([ADR 0021](adr/0021-active-storm-cells.md), [contract](data-contract.md#active-storms-on-r2)).
Each update clusters the open hour, and the previous one until 15 minutes past its end, with
`labelled_hour` (the catalog's `hour_cells`), links them with the catalog's `link` from its last
tracked hour, and levels them with ADR 0009 on top of the catalog's counts. An hour the catalog has
not tracked is kept as computed and relinked whenever the catalog moves, so ids converge on the
catalog's. A storm that takes over a merged or replaced one takes its level too, so it stays listed.

- **Reads.** Only the silver and bronze files added since the previous update, from the new
  snapshots' manifests; files are listed afresh at start and once a day. Silver commits about
  every 6.5 minutes, GLM flashes reach it after 7 minutes at p95 (2026-10-28), so the service also
  reads lake-writer's spool read-only, as the ADR's temporary input, until silver meets 2 minutes.
- **Hot spots.** The same files feed flash counts per 0.05° cell and hour, so the catalog's rule
  runs every hour without reading three days of silver again; a day's centre is its mean position
  rather than its median.
- **Bounds.** One update at a time, 1 CPU and 1 GiB. A failed update or a snapshot failing
  `scintille_contract.active` leaves the previous object in place. After a restart the service reads
  its last snapshot back; a vanished provisional storm is `replaced` by the storm holding most of
  its flashes, or whose hull overlaps it most.

`uv run scintille-active-storms --once --dry-run` runs one update against the lake in the
environment and prints its timings without writing.
