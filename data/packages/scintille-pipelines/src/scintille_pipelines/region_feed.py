"""`regions/`: lightning figures per country, one index every hour and one file per country."""

import hashlib
import json
from collections import defaultdict
from collections.abc import Iterable, Iterator, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta

import numpy as np
import polars as pl
from dagster import (
    AssetExecutionContext,
    AssetKey,
    Backoff,
    Config,
    DefaultScheduleStatus,
    MaterializeResult,
    RetryPolicy,
    ScheduleDefinition,
    asset,
    define_asset_job,
)
from pydantic import AwareDatetime, BaseModel
from pyiceberg.catalog import Catalog
from pyiceberg.exceptions import NoSuchTableError
from pyiceberg.table import Table
from scintille_contract.countries import (
    REGION_DETAIL_MAX_BYTES,
    REGION_INDEX_MAX_BYTES,
    country_list,
)
from scintille_contract.models import (
    SCHEMA_VERSION,
    SOURCE_VALUES,
    Country,
    RegionCounts,
    RegionDay,
    RegionDetail,
    RegionIndex,
    RegionSource,
    RegionStorm,
    StormIndexPage,
    StormSummary,
)

from .geocoding import Borders
from .gold.models import SOURCE_SLA_DAILY
from .region_hourly import (
    REGION_HOURLY,
    SCHEMA,
    Progress,
    floor_day,
    floor_hour,
    read_progress,
    region_hourly,
    utc_now,
)
from .resources import FeedResource, LakeResource
from .storm_catalog import LATEST_INDEX_PATH, CatalogStore, ObjectCatalogStore
from .storm_search import _current
from .storms import STORMS, _between
from .tracking import HOUR

INDEX_PATH = "regions/index.json"
STATE_PATH = "_pipeline/regions/state.json"
HEADERS = {"Content-Type": "application/json", "Cache-Control": "public, max-age=300"}
DAY = timedelta(days=1)
DAYS = 30
STORM_WINDOW = timedelta(days=60)
TOP = 5
# Days whose completeness may still be corrected.
REMEASURED = 2
# The catalog publishes a storm some time after gold.storms closes it.
SETTLE = timedelta(hours=6)
PAGES = 8
IO_THREADS = 16


class RegionState(BaseModel):
    """What the next run needs, so it reads only new storms and writes only changed files."""

    since: AwareDatetime
    """Start of the oldest storm that may still change."""
    storms: dict[str, list[RegionStorm]]
    completeness: dict[date, dict[str, float]]
    """Share of the expected files received, per day and source."""
    files: dict[str, str]
    """Digest of each published file, its publication time left out."""


def region_path(code: str) -> str:
    return f"regions/{code}.json"


def encode(path: str, document: BaseModel, limit: int) -> bytes:
    body = document.model_dump_json().encode()
    if len(body) > limit:
        raise ValueError(f"{path} is {len(body)} bytes, over its limit of {limit}")
    return body


def _rows(table: Table, row_filter: str, fields: tuple[str, ...]) -> pl.DataFrame:
    df = pl.from_arrow(table.scan(row_filter=row_filter, selected_fields=fields).to_arrow())
    assert isinstance(df, pl.DataFrame)
    return df


def read_counts(table: Table, start: datetime, end: datetime) -> pl.DataFrame:
    return _rows(table, _between("hour", start, end), tuple(SCHEMA.names())).cast(SCHEMA)


def region_index(counts: pl.DataFrame, progress: Progress, now: datetime) -> RegionIndex:
    until = progress.until
    day = floor_day(until - HOUR)
    flashes = pl.col("flashes")
    totals = {
        str(row["country_code"]): row
        for row in counts.filter(pl.col("hour").is_between(until - DAY, until, closed="left"))
        .group_by("country_code")
        .agg(
            last_hour=flashes.filter(pl.col("hour") == until - HOUR).sum(),
            last_24_hours=flashes.sum(),
            today=flashes.filter(pl.col("hour") >= day).sum(),
        )
        .to_dicts()
    }
    none = {"last_hour": 0, "last_24_hours": 0, "today": 0}
    return RegionIndex(
        schema_version=SCHEMA_VERSION,
        published_at=now,
        until=until,
        day=day.date().isoformat(),
        sources=[
            RegionSource(source=s, last_observation_time=progress.observed.get(s))
            for s in SOURCE_VALUES
        ],
        regions=[
            RegionCounts(code=c.code, **{k: totals.get(c.code, none)[k] for k in none})
            for c in country_list().countries
        ],
    )


def completeness(country: Country, received: Mapping[str, float]) -> float | None:
    """Files received that day, each satellite weighted by the part of the country it counts."""
    parts = [(s.counted, received.get(s.source)) for s in country.satellites if s.counted]
    known = [(weight, value) for weight, value in parts if value is not None]
    if len(known) < len(parts):
        return None
    return round(sum(w * v for w, v in known) / sum(w for w, _ in known), 3)


def closed_days(progress: Progress) -> list[date]:
    """The closed UTC days counted, the last DAYS of them, oldest first."""
    end = floor_day(progress.until)
    start = max(floor_day(progress.since), end - DAYS * DAY)
    return [(start + i * DAY).date() for i in range((end - start) // DAY)]


def region_details(
    progress: Progress,
    counts: pl.DataFrame,
    received: Mapping[date, Mapping[str, float]],
    storms: Mapping[str, Sequence[RegionStorm]],
    now: datetime,
) -> list[RegionDetail]:
    days = closed_days(progress)
    totals = {
        (code, day): flashes
        for code, day, flashes in counts.group_by("country_code", pl.col("hour").dt.date())
        .agg(pl.col("flashes").sum())
        .iter_rows()
    }
    return [
        RegionDetail(
            schema_version=SCHEMA_VERSION,
            published_at=now,
            code=country.code,
            first_day=(days[0] if days else floor_day(progress.since).date()).isoformat(),
            days=[
                RegionDay(
                    day=day.isoformat(),
                    flashes=totals.get((country.code, day), 0),
                    completeness=completeness(country, received.get(day, {})),
                )
                for day in days
            ],
            latest_storms=list(storms.get(country.code, []))[:TOP],
            biggest_storms=sorted(
                storms.get(country.code, []), key=lambda s: (-s.flashes, -s.t_start.timestamp())
            )[:TOP],
        )
        for country in country_list().countries
    ]


def published_storms(store: CatalogStore, since: datetime) -> Iterator[list[StormSummary]]:
    """Storms of the public index that started at `since` or later, a few pages at a time from
    its end."""
    body = store.get(LATEST_INDEX_PATH)
    if body is None:
        return
    page = _current(StormIndexPage, body)
    batch, end = page.storms, page.page
    with ThreadPoolExecutor(PAGES) as pool:
        while batch:
            yield [s for s in batch if s.t_start >= since]
            if min(s.t_start for s in batch) < since:
                return
            start = max(0, end - PAGES)
            bodies = pool.map(store.get, [f"storms/index/{i}.json" for i in range(start, end)])
            batch = [s for b in bodies if b for s in _current(StormIndexPage, b).storms]
            end = start


def needed(storms: Iterable[RegionStorm], since: datetime) -> list[RegionStorm]:
    """Latest first, without the storms that can never be among the biggest: TOP later ones,
    which leave the window after them, are bigger."""
    kept: list[RegionStorm] = []
    for storm in sorted(storms, key=lambda s: (s.t_start, s.slug), reverse=True):
        if storm.t_start >= since and sum(k.flashes > storm.flashes for k in kept) < TOP:
            kept.append(storm)
    return kept


def with_new_storms(
    known: Mapping[str, Sequence[RegionStorm]],
    published: Iterable[StormSummary],
    centres: Mapping[str, tuple[float, float]],
    since: datetime,
) -> dict[str, list[RegionStorm]]:
    """Adds the storms that are over to the country under their centre."""
    over = [s for s in published if s.closed and s.storm_id in centres]
    points = np.array([centres[s.storm_id] for s in over]).reshape(-1, 2)
    storms = {code: {s.slug: s for s in items} for code, items in known.items()}
    grouped: dict[str, dict[str, RegionStorm]] = defaultdict(dict, storms)
    for storm, code in zip(over, Borders.load().locate(points[:, 0], points[:, 1]), strict=True):
        if code is not None:
            fields = storm.model_dump(include=set(RegionStorm.model_fields))
            grouped[code][storm.slug] = RegionStorm(**fields)
    kept = {code: needed(grouped[code].values(), since) for code in sorted(grouped)}
    return {code: items for code, items in kept.items() if items}


def read_storms(table: Table, since: datetime) -> pl.DataFrame:
    return _rows(
        table,
        f"storm_start >= '{floor_hour(since).isoformat()}'",
        ("storm_id", "t_start", "last_window", "closed", "lat", "lon"),
    )


def unsettled_since(storms: pl.DataFrame, default: datetime) -> datetime:
    """Start of the oldest storm still active, or over for less than SETTLE."""
    moving = storms.filter(
        ~pl.col("closed") | (pl.col("last_window") >= pl.col("last_window").max() - SETTLE)
    )
    first = moving["t_start"].min()
    return first if isinstance(first, datetime) else default


def read_state(store: CatalogStore) -> RegionState | None:
    body = store.get(STATE_PATH)
    return None if body is None else RegionState.model_validate_json(body)


def digest(detail: RegionDetail) -> str:
    content = detail.model_dump(mode="json", exclude={"published_at", "schema_version"})
    return hashlib.sha256(json.dumps(content, sort_keys=True).encode()).hexdigest()[:16]


def publish_details(
    store: CatalogStore, details: Sequence[RegionDetail], published: Mapping[str, str]
) -> dict[str, str]:
    """Writes the files whose content changed; returns the digest of every file."""
    digests = {d.code: digest(d) for d in details}
    bodies = {
        region_path(d.code): encode(region_path(d.code), d, REGION_DETAIL_MAX_BYTES)
        for d in details
        if published.get(d.code) != digests[d.code]
    }
    with ThreadPoolExecutor(IO_THREADS) as pool:
        list(pool.map(lambda path: store.put(path, bodies[path], HEADERS), bodies))
    return digests


def read_completeness(
    table: Table | None, days: Sequence[date], known: Mapping[date, dict[str, float]]
) -> dict[date, dict[str, float]]:
    """The last REMEASURED days and those not known yet, read from `gold.source_sla_daily`."""
    kept = {day: known[day] for day in days[:-REMEASURED] if day in known}
    missing = [day for day in days if day not in kept]
    if table is None or not missing:
        return kept
    rows = _rows(table, f"day >= '{missing[0].isoformat()}'", ("day", "source", "completeness"))
    for day, source, value in rows.sort("day", "source").rows():
        if day in missing:
            kept.setdefault(day, {})[source] = value
    return kept


def load(catalog: Catalog, identifier: tuple[str, str]) -> Table | None:
    try:
        return catalog.load_table(identifier)
    except NoSuchTableError:
        return None


@asset(
    key=["feeds", "region_index"],
    deps=[region_hourly],
    group_name="feeds",
    pool="region-hourly",
    description="Publishes `regions/index.json` to R2: last hour, last 24 h and today per country.",
)
def region_index_feed(lake: LakeResource, feed_bucket: FeedResource) -> MaterializeResult:  # type: ignore[type-arg]
    table = lake.catalog().load_table(REGION_HOURLY.identifier)
    progress = read_progress(table)
    if progress is None:
        return MaterializeResult(metadata={"written": False})
    counts = read_counts(table, progress.until - DAY, progress.until)
    index = region_index(counts, progress, utc_now())
    body = encode(INDEX_PATH, index, REGION_INDEX_MAX_BYTES)
    ObjectCatalogStore(feed_bucket.store()).put(INDEX_PATH, body, HEADERS)
    return MaterializeResult(
        metadata={
            "written": True,
            "until": progress.until.isoformat(),
            "bytes": len(body),
            "countries": len(index.regions),
            "with_lightning": sum(r.last_24_hours > 0 for r in index.regions),
        }
    )


class RegionsConfig(Config):
    """`rebuild` reads the storms and the completeness of the whole window again."""

    rebuild: bool = False


@asset(
    key=["feeds", "regions"],
    deps=[
        region_hourly,
        AssetKey(["gold", "source_sla_daily"]),
        AssetKey(["gold", "storms"]),
        AssetKey(["feeds", "storm_catalog"]),
    ],
    group_name="feeds",
    pool="region-files",
    description="Publishes the `regions/<CC>.json` that changed to R2: 30 closed days and the "
    "latest and biggest storms of each country.",
)
def regions_feed(
    context: AssetExecutionContext,
    config: RegionsConfig,
    lake: LakeResource,
    feed_bucket: FeedResource,
) -> MaterializeResult:  # type: ignore[type-arg]
    catalog = lake.catalog()
    table = load(catalog, REGION_HOURLY.identifier)
    progress = None if table is None else read_progress(table)
    if table is None or progress is None:
        return MaterializeResult(metadata={"written": 0})
    store = ObjectCatalogStore(feed_bucket.store())
    state = read_state(store)
    oldest = progress.until - STORM_WINDOW
    since = oldest if state is None or config.rebuild else max(state.since, oldest)
    storms = {} if state is None or config.rebuild else state.storms
    storms_table = load(catalog, STORMS.identifier)
    if storms_table is not None:
        rows = read_storms(storms_table, since)
        centres = {i: (lat, lon) for i, lat, lon in rows.select("storm_id", "lat", "lon").rows()}
        for batch in published_storms(store, since):
            storms = with_new_storms(storms, batch, centres, oldest)
        since = max(since, unsettled_since(rows, since))
    days = closed_days(progress)
    received = read_completeness(
        load(catalog, SOURCE_SLA_DAILY.table.identifier),
        days,
        {} if state is None or config.rebuild else state.completeness,
    )
    end = floor_day(progress.until)
    counts = read_counts(table, end - DAYS * DAY, end)
    details = region_details(progress, counts, received, storms, utc_now())
    published = {} if state is None else state.files
    files = publish_details(store, details, published)
    new_state = RegionState(since=since, storms=storms, completeness=received, files=files)
    if new_state != state:
        store.put(STATE_PATH, new_state.model_dump_json().encode(), HEADERS)
    return MaterializeResult(
        metadata={
            "written": sum(published.get(code) != value for code, value in files.items()),
            "days": len(days),
            "storms": sum(map(len, storms.values())),
            "storms_since": since.isoformat(),
        }
    )


RETRY = RetryPolicy(max_retries=3, delay=30, backoff=Backoff.EXPONENTIAL)
RUN_TAGS = {"dagster/max_runtime": "3600"}

hourly_regions = define_asset_job(
    "hourly_regions",
    selection=[region_hourly, region_index_feed],
    op_retry_policy=RETRY,
    run_tags=RUN_TAGS,
)
# Every satellite's last files of the hour are in silver by then, and the clouds frame is done.
hourly_regions_schedule = ScheduleDefinition(
    job=hourly_regions,
    cron_schedule="30 * * * *",
    execution_timezone="UTC",
    default_status=DefaultScheduleStatus.RUNNING,
)

region_files = define_asset_job(
    "region_files", selection=[regions_feed], op_retry_policy=RETRY, run_tags=RUN_TAGS
)
# 8 times a day, so 160 files stay under 1,300 writes. After the storm catalog (:35), and the first
# run of a day after daily_gold (01:30), which measures the day before.
region_files_schedule = ScheduleDefinition(
    job=region_files,
    cron_schedule="52 1-22/3 * * *",
    execution_timezone="UTC",
    default_status=DefaultScheduleStatus.RUNNING,
)
