"""`cities/<slug>.json`: lightning around each city with a page, on its own clock."""

import logging
from collections import defaultdict
from collections.abc import Callable, Collection, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from itertools import pairwise
from zoneinfo import ZoneInfo

import numpy as np
import polars as pl
from dagster import AssetKey, MaterializeResult, asset
from pyiceberg.catalog import Catalog
from pyiceberg.table import Table
from scintille_contract.cities import CITY_DETAIL_MAX_BYTES, CITY_MAP_FLASHES, city_list
from scintille_contract.models import (
    SCHEMA_VERSION,
    City,
    CityDay,
    CityDetail,
    CityMap,
    CityPeak,
    CityPeriod,
    CityPicture,
    CityStorm,
)

from .city_flashes import CITY_FLASHES, city_flashes
from .city_hourly import CITY_HOURLY, QUARTER_MS, QUARTERS, city_hourly
from .city_picture import night_picture
from .geocoding import EARTH_RADIUS_KM
from .local_time import DAY, day_bounds, last_closed_day, last_night, night_bounds
from .region_feed import (
    HEADERS,
    IO_THREADS,
    STORM_WINDOW,
    UTC_DAYS,
    Received,
    _rows,
    encode,
    load,
    local_days,
)
from .region_hourly import Progress, floor_day, hours_between, read_progress, utc_now
from .resources import FeedResource, LakeResource
from .source_hourly import SLOTS, SOURCE_HOURLY, source_hourly
from .storm_catalog import CatalogStore, ObjectCatalogStore, published_slugs
from .storm_levels import STORM_LEVELS
from .storm_names import STORM_NAMES
from .storm_passages import STORM_PASSAGES, storm_passages
from .storms import _between

QUARTER = timedelta(milliseconds=QUARTER_MS)
STORMS_SHOWN = 10
#: Under this share of the expected data, a night has no picture: its count is a minimum.
COMPLETE = 0.9
log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Hour:
    near: int = 0
    wide: int = 0
    quarters: tuple[int, ...] = (0,) * len(QUARTERS)
    first: datetime | None = None
    last: datetime | None = None


#: As short as the pages: the picture of a new night takes the address of the last one.
PICTURE_HEADERS = {"Content-Type": "image/png", "Cache-Control": "public, max-age=300"}

type Hours = Mapping[datetime, Hour]


def city_path(slug: str) -> str:
    return f"cities/{slug}.json"


def hours_by_city(rows: pl.DataFrame) -> Mapping[int, Hours]:
    """The hours with lightning around each city."""
    out: dict[int, dict[datetime, Hour]] = defaultdict(dict)
    for r in rows.to_dicts():
        quarters = tuple(r[q] for q in QUARTERS)
        out[r["city_id"]][r["hour"]] = Hour(
            r["near"], r["wide"], quarters, r["first_near"], r["last_near"]
        )
    return out


def period(
    city: City, hours: Hours, received: Received, start: datetime, end: datetime, until: datetime
) -> CityPeriod:
    stop = max(start, min(end, until))
    rows = [hours.get(t, Hour()) for t in hours_between(start, stop)]
    quarters = [n for row in rows for n in row.quarters]
    halves = [a + b for a, b in pairwise(quarters)]
    most = max(halves, default=0)
    return CityPeriod(
        start=start,
        end=end,
        flashes=sum(row.near for row in rows),
        within_50_km=sum(row.wide for row in rows),
        completeness=round(received.by(city.source, start, stop), 3) if rows else None,
        first=min((row.first for row in rows if row.first), default=None),
        last=max((row.last for row in rows if row.last), default=None),
        peak=CityPeak(start=start + halves.index(most) * QUARTER, flashes=most) if most else None,
        hours=[row.near for row in rows],
    )


def city_map(city: City, start: datetime, end: datetime, flashes: pl.DataFrame) -> CityMap | None:
    """The flashes of a period, or evenly spread ones when there are too many to draw."""
    if flashes.is_empty():
        return None
    one_in = -(-flashes.height // CITY_MAP_FLASHES)
    drawn = flashes.sort("event_time", "lat", "lon")[::one_in]
    # Hundreds of metres per degree of latitude.
    degree = np.radians(EARTH_RADIUS_KM) * 10
    east = (drawn["lon"].to_numpy() - city.lon) * degree * np.cos(np.radians(city.lat))
    north = (drawn["lat"].to_numpy() - city.lat) * degree
    return CityMap(
        start=start,
        end=end,
        flashes=flashes.height,
        one_in=one_in,
        east=np.rint(east).astype(int).tolist(),
        north=np.rint(north).astype(int).tolist(),
        minute=(drawn["event_time"] - start).dt.total_minutes().to_list(),
    )


def city_storms(
    passages: pl.DataFrame, names: pl.DataFrame, levels: pl.DataFrame, published: Collection[str]
) -> Mapping[int, Sequence[CityStorm]]:
    """The published storms that are over, latest first around each city."""
    distance = pl.col("distance_km")
    middle = pl.col("t_start") + (pl.col("t_end") - pl.col("t_start")) / 2
    rows = (
        passages.sort("hour")
        .group_by("storm_id", "city_id")
        .agg(
            start=pl.col("t_start").min(),
            end=pl.col("t_end").max(),
            closest=middle.get(distance.arg_min()),
            distance_km=distance.min(),
        )
        .join(names.filter(pl.col("slug").is_in(list(published))), on="storm_id")
        .join(levels.filter("closed"), on="storm_id")
        .sort("closest", "slug", descending=True)
    )
    fields = list(CityStorm.model_fields)
    return {
        int(city): [CityStorm(**row) for row in storms.head(STORMS_SHOWN).select(fields).to_dicts()]
        for (city,), storms in rows.partition_by("city_id", as_dict=True).items()
    }


def that_struck(passages: pl.DataFrame, struck: pl.DataFrame, since: datetime) -> pl.DataFrame:
    """Without the storms that had no flash near the city: an outline is wider than its flashes."""
    # Nothing was counted before `since`: these storms stay.
    near = pl.col("near").fill_null(pl.col("hour") < since)
    return (
        passages.join(
            struck.select("hour", "city_id", near=pl.col("near") > 0),
            on=["hour", "city_id"],
            how="left",
        )
        .filter(near.any().over("storm_id", "city_id"))
        .drop("near")
    )


def read_storms(
    catalog: Catalog, counts: Table, progress: Progress, published: Collection[str]
) -> Mapping[int, Sequence[CityStorm]]:
    until = progress.until
    tables = [load(catalog, t.identifier) for t in (STORM_PASSAGES, STORM_NAMES, STORM_LEVELS)]
    if any(table is None for table in tables):
        return {}
    passages, names, levels = (table for table in tables if table is not None)
    rows = _rows(
        passages,
        f"hour >= '{(until - STORM_WINDOW).isoformat()}'",
        ("hour", "storm_id", "storm_start", "city_id", "t_start", "t_end", "distance_km"),
    )
    if rows.is_empty():
        return {}
    ids = ", ".join(str(c.id) for c in city_list().cities)
    window = _between("hour", until - STORM_WINDOW, until)
    struck = _rows(
        counts, f"near > 0 AND city_id IN ({ids}) AND {window}", ("hour", "city_id", "near")
    )
    rows = that_struck(rows, struck, progress.since)
    if rows.is_empty():
        return {}
    first = rows["storm_start"].min()
    assert isinstance(first, datetime)
    storm_ids = ", ".join(f"'{i}'" for i in sorted(set(rows["storm_id"])))
    these = f"storm_start >= '{first.isoformat()}' AND storm_id IN ({storm_ids})"
    return city_storms(
        rows,
        _rows(names, these, ("storm_id", "slug", "name")),
        _rows(levels, these, ("storm_id", "closed", "flashes", "level", "level_name")),
        published,
    )


def city_details(
    progress: Progress,
    around: pl.DataFrame,
    sources: pl.DataFrame,
    storms: Mapping[int, Sequence[CityStorm]],
    read_flashes: Callable[[Mapping[int, CityPeriod]], pl.DataFrame],
    now: datetime,
) -> dict[str, CityDetail]:
    received = Received(sources)
    by_city = hours_by_city(around)
    until = progress.until
    details: dict[str, CityDetail] = {}
    for city in city_list().cities:
        zone = city.time_zone
        hours = by_city.get(city.id, {})

        def on(
            bounds: tuple[datetime, datetime], city: City = city, hours: Hours = hours
        ) -> CityPeriod:
            return period(city, hours, received, *bounds, until)

        morning = last_night(until, zone)
        today = on(day_bounds(last_closed_day(until, zone) + DAY, zone))
        closed = {day: on(day_bounds(day, zone)) for day in local_days(progress, zone)}
        latest_first = [today, *reversed(closed.values())]
        details[city.slug] = CityDetail(
            schema_version=SCHEMA_VERSION,
            published_at=now,
            until=until,
            id=city.id,
            night=on(night_bounds(morning, zone)),
            night_before=on(night_bounds(morning - DAY, zone)),
            today=today,
            last_lightning=next((p for p in latest_first if p.flashes), None),
            days=[
                CityDay(
                    day=day.isoformat(),
                    flashes=p.flashes,
                    within_50_km=p.within_50_km,
                    completeness=p.completeness or 0,
                )
                for day, p in closed.items()
            ],
            map=None,
            storms=list(storms.get(city.id, [])),
            picture=None,
        )
    shown = {
        d.id: p for d in details.values() if (p := d.night if d.night.flashes else d.last_lightning)
    }
    flashes = read_flashes(shown) if shown else None
    for city in city_list().cities:
        if flashes is not None and (p := shown.get(city.id)):
            drawn = city_map(city, p.start, p.end, flashes.filter(pl.col("city_id") == city.id))
            details[city.slug] = details[city.slug].model_copy(update={"map": drawn})
    return details


def published_picture(store: CatalogStore, slug: str) -> CityPicture | None:
    body = store.get(city_path(slug))
    try:
        return CityDetail.model_validate_json(body).picture if body else None
    except ValueError:
        # Written with another version of the contract.
        return None


def with_picture(store: CatalogStore, city: City, detail: CityDetail) -> CityDetail:
    """The file with the picture of its night, drawn once it is over. Never fails the feed."""
    night = detail.night
    over = night.end <= detail.until and (night.completeness or 0) >= COMPLETE
    if not (over and night.flashes and detail.map):
        return detail
    picture = CityPicture(path=f"cities/{city.slug}.png", start=night.start, flashes=night.flashes)
    try:
        # Drawn again only when late data changed the count.
        if published_picture(store, city.slug) != picture:
            day = night.start.astimezone(ZoneInfo(city.time_zone)).date()
            name = f"scintille-{city.slug}-{day}.png"
            headers = PICTURE_HEADERS | {"Content-Disposition": f'attachment; filename="{name}"'}
            store.put(picture.path, night_picture(city, night, detail.map), headers)
    except Exception:
        log.exception("no picture of %s", city.slug)
        return detail
    return detail.model_copy(update={"picture": picture})


@asset(
    key=["feeds", "cities"],
    deps=[
        city_hourly,
        source_hourly,
        city_flashes,
        storm_passages,
        AssetKey(["feeds", "storm_catalog"]),
    ],
    group_name="feeds",
    pool="region-hourly",
    description="Publishes `cities/<slug>.json` to R2 for each city with a page: last night, today "
    "and 30 local days, the flashes to draw on its map, and the storms that passed over it.",
)
def cities_feed(lake: LakeResource, feed_bucket: FeedResource) -> MaterializeResult:  # type: ignore[type-arg]
    catalog = lake.catalog()
    counts, sources, places = (
        catalog.load_table(t.table.identifier) for t in (CITY_HOURLY, SOURCE_HOURLY, CITY_FLASHES)
    )
    known = [p for t in (counts, sources, places) if (p := read_progress(t)) is not None]
    if len(known) < 3:
        return MaterializeResult(metadata={"written": 0})
    progress = replace(
        known[0], since=max(p.since for p in known[:2]), until=min(p.until for p in known)
    )
    window = _between("hour", floor_day(progress.until) - UTC_DAYS * DAY, progress.until)
    ids = ", ".join(str(c.id) for c in city_list().cities)

    def read_flashes(shown: Mapping[int, CityPeriod]) -> pl.DataFrame:
        filters = [
            f"(city_id = {i} AND {_between('hour', p.start, min(p.end, progress.until))})"
            for i, p in shown.items()
        ]
        return _rows(places, " OR ".join(filters), ("city_id", "event_time", "lat", "lon"))

    store = ObjectCatalogStore(feed_bucket.store())
    details = city_details(
        progress,
        _rows(counts, f"city_id IN ({ids}) AND {window}", tuple(CITY_HOURLY.schema.names())),
        _rows(sources, window, ("hour", "source", *SLOTS)),
        read_storms(catalog, counts, progress, published_slugs(store)),
        read_flashes,
        utc_now(),
    )
    with ThreadPoolExecutor(IO_THREADS) as pool:
        drawn = list(
            pool.map(lambda c: with_picture(store, c, details[c.slug]), city_list().cities)
        )
    details = {city.slug: d for city, d in zip(city_list().cities, drawn, strict=True)}
    bodies = {
        city_path(slug): encode(city_path(slug), detail, CITY_DETAIL_MAX_BYTES)
        for slug, detail in details.items()
    }
    with ThreadPoolExecutor(IO_THREADS) as pool:
        list(pool.map(lambda path: store.put(path, bodies[path], HEADERS), bodies))
    return MaterializeResult(
        metadata={
            "written": len(bodies),
            "until": progress.until.isoformat(),
            "bytes": sum(map(len, bodies.values())),
            "largest": max(map(len, bodies.values())),
            "with_lightning": sum(d.night.flashes > 0 for d in details.values()),
            "storms": sum(len(d.storms) for d in details.values()),
            "pictures": sum(d.picture is not None for d in details.values()),
        }
    )
