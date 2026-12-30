"""`regions/`: lightning figures per country, one index every hour and one file per country."""

import hashlib
import json
from collections import defaultdict
from collections.abc import Iterable, Iterator, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from typing import Any

import numpy as np
import polars as pl
from dagster import (
    AssetKey,
    AssetSelection,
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
    REGION_NIGHTS_MAX_BYTES,
    country_list,
)
from scintille_contract.models import (
    SCHEMA_VERSION,
    SOURCE_VALUES,
    Country,
    NightCity,
    RegionCounts,
    RegionDay,
    RegionDetail,
    RegionIndex,
    RegionNight,
    RegionNights,
    RegionSource,
    RegionStorm,
    StormIndexPage,
    StormSummary,
)

from .cities import Cities
from .city_hourly import CITY_HOURLY, city_hourly
from .geocoding import Borders
from .gold.models import SOURCE_SLA_DAILY
from .local_time import (
    DAY,
    day_bounds,
    last_closed_day,
    last_night,
    night_bounds,
    offset_hours,
    share_received,
)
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
from .source_hourly import SLOTS, SOURCE_HOURLY, source_hourly
from .storm_catalog import LATEST_INDEX_PATH, CatalogStore, ObjectCatalogStore
from .storm_search import _current
from .storms import STORMS, _between
from .tracking import HOUR

INDEX_PATH = "regions/index.json"
NIGHTS_PATH = "regions/nights.json"
STATE_PATH = "_pipeline/regions/state.json"
HEADERS = {"Content-Type": "application/json", "Cache-Control": "public, max-age=300"}
DAYS = 30
# 30 local days, wherever they start and end, lie within these UTC days and the one under way.
UTC_DAYS = DAYS + 2
STORM_WINDOW = timedelta(days=60)
TOP = 5
# Evening reflections of the sun are counted as flashes there.
NO_NIGHT = frozenset({"NZ"})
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


def utc_days(progress: Progress) -> list[date]:
    """The closed UTC days counted, the last UTC_DAYS of them, oldest first."""
    end = floor_day(progress.until)
    start = max(floor_day(progress.since), end - UTC_DAYS * DAY)
    return [(start + i * DAY).date() for i in range((end - start) // DAY)]


def local_days(progress: Progress, zone: str) -> list[date]:
    """The closed local days counted, the last DAYS of them, oldest first."""
    last = last_closed_day(progress.until, zone)
    days = [last - i * DAY for i in reversed(range(DAYS))]
    return [day for day in days if day_bounds(day, zone)[0] >= progress.since]


class HourlySums:
    """Flashes of each key between any two UTC hours."""

    def __init__(self, counts: pl.DataFrame, key: str, value: str) -> None:
        hours = counts.group_by(key, "hour").agg(pl.col(value).sum()).sort("hour")
        self.series: dict[Any, tuple[np.ndarray, np.ndarray]] = {
            name: (
                rows["hour"].dt.epoch("s").to_numpy(),
                np.concatenate([[0], rows[value].to_numpy().cumsum()]),
            )
            for (name,), rows in hours.partition_by(key, as_dict=True).items()
        }

    def between(self, key: Any, start: datetime, end: datetime) -> int:
        if key not in self.series:
            return 0
        hours, sums = self.series[key]
        first, last = np.searchsorted(hours, [start.timestamp(), end.timestamp()])
        return int(sums[last] - sums[first])


def region_details(
    progress: Progress,
    counts: pl.DataFrame,
    received: Mapping[date, Mapping[str, float]],
    storms: Mapping[str, Sequence[RegionStorm]],
    now: datetime,
) -> list[RegionDetail]:
    flashes = HourlySums(counts, "country_code", "flashes")

    def detail(country: Country) -> RegionDetail:
        zone = country.time_zone
        days = local_days(progress, zone)
        measured = {day: completeness(country, values) for day, values in received.items()}
        latest = list(storms.get(country.code, []))
        closed = day_bounds(last_closed_day(progress.until, zone), zone)[1]
        return RegionDetail(
            schema_version=SCHEMA_VERSION,
            published_at=now,
            code=country.code,
            utc_offset=offset_hours(closed - HOUR, zone),
            first_day=(days[0] if days else floor_day(progress.since).date()).isoformat(),
            days=[
                RegionDay(
                    day=day.isoformat(),
                    flashes=flashes.between(country.code, *day_bounds(day, zone)),
                    completeness=share_received(measured, *day_bounds(day, zone)),
                )
                for day in days
            ],
            latest_storms=latest[:TOP],
            biggest_storms=sorted(latest, key=lambda s: (-s.flashes, -s.t_start.timestamp()))[:TOP],
        )

    return [detail(country) for country in country_list().countries]


class Received:
    """Share of the ten-minute slots of a period with flashes from a satellite."""

    def __init__(self, sources: pl.DataFrame) -> None:
        slots = pl.sum_horizontal(pl.col(slot) > 0 for slot in SLOTS).cast(pl.Int64)
        self.slots = HourlySums(sources.with_columns(slots=slots), "source", "slots")

    def by(self, source: str, start: datetime, end: datetime) -> float:
        return self.slots.between(source, start, end) / ((end - start) / HOUR * len(SLOTS))

    def between(self, country: Country, start: datetime, end: datetime) -> float:
        """The satellites of the country, each weighted by the part of it that it counts."""
        parts = [(s.counted, self.by(s.source, start, end)) for s in country.satellites]
        return round(sum(w * v for w, v in parts) / sum(w for w, _ in parts), 3)


def region_nights(
    until: datetime,
    counts: pl.DataFrame,
    around: pl.DataFrame,
    sources: pl.DataFrame,
    now: datetime,
) -> RegionNights:
    """The last night of each country and of its main cities, over or under way."""
    flashes = HourlySums(counts, "country_code", "flashes")
    near = HourlySums(around, "city_id", "near")
    received = Received(sources)
    cities = Cities.load()
    touched: dict[str, list[NightCity]] = defaultdict(list)
    for i in cities.main():
        zone = str(cities.zones[i])
        n = near.between(int(cities.ids[i]), *night_bounds(last_night(until, zone), zone))
        if n > 0 and cities.codes[i] is not None:
            city = NightCity(id=int(cities.ids[i]), name=str(cities.names[i]), flashes=n)
            touched[cities.codes[i]].append(city)

    def night(country: Country) -> RegionNight:
        zone = country.time_zone
        start, end = night_bounds(last_night(until, zone), zone)
        return RegionNight(
            code=country.code,
            start=start,
            end=end,
            utc_offset=offset_hours(end - HOUR, zone),
            flashes=flashes.between(country.code, start, end),
            completeness=received.between(country, start, min(end, until)),
            cities=sorted(touched[country.code], key=lambda c: (-c.flashes, c.id))[:TOP],
        )

    return RegionNights(
        schema_version=SCHEMA_VERSION,
        published_at=now,
        until=until,
        nights=[night(c) for c in country_list().countries if c.code not in NO_NIGHT],
    )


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


@asset(
    key=["feeds", "region_nights"],
    deps=[region_hourly, city_hourly, source_hourly],
    group_name="feeds",
    pool="region-hourly",
    description="Publishes `regions/nights.json` to R2: the last night of each country, from 18:00 "
    "to 06:00 on its clock, and the cities it touched most.",
)
def region_nights_feed(lake: LakeResource, feed_bucket: FeedResource) -> MaterializeResult:  # type: ignore[type-arg]
    catalog = lake.catalog()
    regions, cities, sources = (
        catalog.load_table(table.identifier)
        for table in (REGION_HOURLY, CITY_HOURLY.table, SOURCE_HOURLY.table)
    )
    progress = [p for t in (regions, cities, sources) if (p := read_progress(t)) is not None]
    if len(progress) < 3:
        return MaterializeResult(metadata={"written": False})
    until = min(p.until for p in progress)
    # The oldest night shown started less than two days before, in the west of the Pacific.
    start = floor_day(until) - 2 * DAY
    window = _between("hour", start, until)
    nights = region_nights(
        until,
        read_counts(regions, start, until),
        _rows(cities, window, ("hour", "city_id", "near")),
        _rows(sources, window, ("hour", "source", *SLOTS)),
        utc_now(),
    )
    body = encode(NIGHTS_PATH, nights, REGION_NIGHTS_MAX_BYTES)
    ObjectCatalogStore(feed_bucket.store()).put(NIGHTS_PATH, body, HEADERS)
    return MaterializeResult(
        metadata={
            "written": True,
            "until": until.isoformat(),
            "bytes": len(body),
            "with_lightning": sum(n.flashes > 0 for n in nights.nights),
            "cities": sum(len(n.cities) for n in nights.nights),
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
    description="Publishes the `regions/<CC>.json` that changed to R2: 30 closed local days, and "
    "the latest and biggest storms of each country.",
)
def regions_feed(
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
    days = utc_days(progress)
    received = read_completeness(
        load(catalog, SOURCE_SLA_DAILY.table.identifier),
        days,
        {} if state is None or config.rebuild else state.completeness,
    )
    counts = read_counts(table, floor_day(progress.until) - UTC_DAYS * DAY, progress.until)
    details = region_details(progress, counts, received, storms, utc_now())
    published = {} if state is None else state.files
    files = publish_details(store, details, published)
    new_state = RegionState(since=since, storms=storms, completeness=received, files=files)
    if new_state != state:
        store.put(STATE_PATH, new_state.model_dump_json().encode(), HEADERS)
    return MaterializeResult(
        metadata={
            "written": sum(published.get(code) != value for code, value in files.items()),
            "utc_days": len(days),
            "storms": sum(map(len, storms.values())),
            "storms_since": since.isoformat(),
        }
    )


RETRY = RetryPolicy(max_retries=3, delay=30, backoff=Backoff.EXPONENTIAL)
RUN_TAGS = {"dagster/max_runtime": "3600"}

hourly_regions = define_asset_job(
    "hourly_regions",
    selection=AssetSelection.assets(
        region_hourly,
        region_index_feed,
        city_hourly,
        source_hourly,
        region_nights_feed,
        AssetKey(["gold", "city_flashes"]),
        AssetKey(["gold", "storm_passages"]),
        AssetKey(["feeds", "cities"]),
    ),
    config={"execution": {"config": {"multiprocess": {"max_concurrent": 2}}}},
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
# A day closes every hour somewhere: only the files that change are written, about 1,000 a day.
# After the storm catalog (:35), and daily_gold (01:30), which measures the day before.
region_files_schedule = ScheduleDefinition(
    job=region_files,
    cron_schedule="52 * * * *",
    execution_timezone="UTC",
    default_status=DefaultScheduleStatus.RUNNING,
)
