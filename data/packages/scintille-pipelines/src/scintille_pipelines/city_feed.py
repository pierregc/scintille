"""`cities/<slug>.json`: lightning around each city with a page, on its own clock."""

from collections import defaultdict
from collections.abc import Callable, Mapping
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from itertools import pairwise

import numpy as np
import polars as pl
from dagster import MaterializeResult, asset
from scintille_contract.cities import CITY_DETAIL_MAX_BYTES, CITY_MAP_FLASHES, city_list
from scintille_contract.models import (
    SCHEMA_VERSION,
    City,
    CityDay,
    CityDetail,
    CityMap,
    CityPeak,
    CityPeriod,
)

from .city_flashes import CITY_FLASHES, city_flashes
from .city_hourly import CITY_HOURLY, QUARTER_MS, QUARTERS, city_hourly
from .geocoding import EARTH_RADIUS_KM
from .local_time import DAY, day_bounds, last_closed_day, last_night, night_bounds
from .region_feed import HEADERS, IO_THREADS, UTC_DAYS, Received, _rows, encode, local_days
from .region_hourly import Progress, floor_day, hours_between, read_progress, utc_now
from .resources import FeedResource, LakeResource
from .source_hourly import SLOTS, SOURCE_HOURLY, source_hourly
from .storm_catalog import ObjectCatalogStore
from .storms import _between

QUARTER = timedelta(milliseconds=QUARTER_MS)


@dataclass(frozen=True)
class Hour:
    near: int = 0
    wide: int = 0
    quarters: tuple[int, ...] = (0,) * len(QUARTERS)
    first: datetime | None = None
    last: datetime | None = None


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


def city_details(
    progress: Progress,
    around: pl.DataFrame,
    sources: pl.DataFrame,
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


@asset(
    key=["feeds", "cities"],
    deps=[city_hourly, source_hourly, city_flashes],
    group_name="feeds",
    pool="region-hourly",
    description="Publishes `cities/<slug>.json` to R2 for each city with a page: last night, today "
    "and 30 local days, with the flashes to draw on its map.",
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

    details = city_details(
        progress,
        _rows(counts, f"city_id IN ({ids}) AND {window}", tuple(CITY_HOURLY.schema.names())),
        _rows(sources, window, ("hour", "source", *SLOTS)),
        read_flashes,
        utc_now(),
    )
    bodies = {
        city_path(slug): encode(city_path(slug), detail, CITY_DETAIL_MAX_BYTES)
        for slug, detail in details.items()
    }
    store = ObjectCatalogStore(feed_bucket.store())
    with ThreadPoolExecutor(IO_THREADS) as pool:
        list(pool.map(lambda path: store.put(path, bodies[path], HEADERS), bodies))
    return MaterializeResult(
        metadata={
            "written": len(bodies),
            "until": progress.until.isoformat(),
            "bytes": sum(map(len, bodies.values())),
            "largest": max(map(len, bodies.values())),
            "with_lightning": sum(d.night.flashes > 0 for d in details.values()),
        }
    )
