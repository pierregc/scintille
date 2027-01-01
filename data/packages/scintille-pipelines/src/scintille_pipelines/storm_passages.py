"""`gold/storm_passages`: the storms that came over the cities with a page, hour by hour."""

from collections.abc import Collection, Iterable, Sequence
from datetime import datetime, timedelta

import numpy as np
import polars as pl
import shapely
from dagster import (
    AssetCheckResult,
    AssetCheckSeverity,
    AssetCheckSpec,
    AssetKey,
    MaterializeResult,
    asset,
)
from pyiceberg.catalog import Catalog
from pyiceberg.conversions import from_bytes
from pyiceberg.manifest import DataFile
from pyiceberg.partitioning import PartitionField, PartitionSpec
from pyiceberg.schema import Schema
from pyiceberg.table import Table
from pyiceberg.transforms import MonthTransform
from pyiceberg.types import DoubleType, LongType, NestedField, StringType, TimestamptzType
from scintille_contract.cities import city_list
from scintille_contract.models import City
from scintille_lake.migrate import sync_table
from scintille_lake.tables import gold_table

from .active_lake import EPOCH
from .cities import NEAR_KM
from .city_flashes import list_version
from .clustering import KM_PER_DEGREE
from .hourly_table import VERSION, month_of
from .region_feed import load
from .region_hourly import added_since, floor_day, floor_hour, hours_between
from .resources import LakeResource
from .storms import STORM_TRACKS, _between, _scan
from .tracking import HOUR, TIME

SNAPSHOT = "scintille.tracks-snapshot"
KEY = ("hour", "storm_id", "city_id")
SCHEMA = pl.Schema(
    {
        "hour": TIME,
        "storm_id": pl.String(),
        "storm_start": TIME,
        "city_id": pl.Int64(),
        "t_start": TIME,
        "t_end": TIME,
        "distance_km": pl.Float64(),
    }
)
STORM_PASSAGES = gold_table(
    "storm_passages",
    Schema(
        NestedField(1, "hour", TimestamptzType(), required=True),
        NestedField(2, "storm_id", StringType(), required=True),
        NestedField(3, "storm_start", TimestamptzType(), required=True),
        NestedField(4, "city_id", LongType(), required=True),
        NestedField(5, "t_start", TimestamptzType(), required=True, doc="First flash that hour."),
        NestedField(6, "t_end", TimestamptzType(), required=True, doc="Last flash that hour."),
        NestedField(7, "distance_km", DoubleType(), required=True, doc="From outline to centre."),
    ),
    PartitionSpec(PartitionField(1, 1000, MonthTransform(), "month")),
)
FIELDS = ("window_start", "storm_id", "storm_start", "t_start", "t_end")
BOX = ("west", "south", "east", "north")


def near_box(cells: pl.DataFrame, city: City) -> pl.Expr:
    """Cells whose bounding box comes within NEAR_KM of the city, also across 180°."""
    lat = NEAR_KM / KM_PER_DEGREE
    lon = lat / float(np.cos(np.radians(city.lat)))
    width = (pl.col("east") - pl.col("west")) % 360
    beside = (city.lon + lon - pl.col("west")) % 360 <= width + 2 * lon
    return (pl.col("south") <= city.lat + lat) & (pl.col("north") >= city.lat - lat) & beside


def outline_km(hulls: Sequence[str], city: City) -> np.ndarray:
    """Distance from the city to each outline, 0 inside it."""
    shapes = shapely.from_wkt(np.array(hulls, dtype=object))

    def around(points: np.ndarray) -> np.ndarray:
        east = (points[:, 0] - city.lon + 180) % 360 - 180
        scale = KM_PER_DEGREE * np.array([np.cos(np.radians(city.lat)), 1])
        return np.column_stack([east, points[:, 1] - city.lat]) * scale

    return np.asarray(shapely.distance(shapely.transform(shapes, around), shapely.Point(0, 0)))


def passages(cells: pl.DataFrame) -> pl.DataFrame:
    """One row per hour, storm and city within NEAR_KM of its outline."""
    found = [pl.DataFrame(schema=SCHEMA)]
    for city in city_list().cities:
        close = cells.filter(near_box(cells, city))
        if close.is_empty():
            continue
        found.append(
            close.with_columns(
                hour=pl.col("window_start"),
                city_id=pl.lit(city.id, pl.Int64),
                distance_km=pl.Series(outline_km(close["hull"].to_list(), city)).round(1),
            )
            .filter(pl.col("distance_km") <= NEAR_KM)
            .select(pl.col(c).cast(t) for c, t in SCHEMA.items())
        )
    return pl.concat(found).sort(KEY)


def tracked_hours(table: Table, files: Iterable[DataFile]) -> list[datetime]:
    """Hours with cells in these files, from their column statistics."""
    field = table.schema().find_field("window_start").field_id
    hours: set[datetime] = set()
    for file in files:
        first, last = (
            floor_hour(EPOCH + timedelta(microseconds=int(from_bytes(TimestamptzType(), b[field]))))
            for b in (file.lower_bounds, file.upper_bounds)
        )
        hours.update(hours_between(first, last + HOUR))
    return sorted(hours)


def read_passages(tracks: Table, hours: Collection[datetime]) -> pl.DataFrame:
    parts = [pl.DataFrame(schema=SCHEMA)]
    for day in sorted({floor_day(h) for h in hours}):
        wanted = [h for h in hours if floor_day(h) == day]
        cells = pl.from_arrow(
            tracks.scan(
                row_filter=_between("window_start", wanted[0], wanted[-1] + HOUR),
                selected_fields=(*FIELDS, *BOX, "hull"),
            ).to_arrow()
        )
        assert isinstance(cells, pl.DataFrame)
        parts.append(passages(cells.filter(pl.col("window_start").is_in(wanted))))
    return pl.concat(parts)


CHECK = AssetCheckSpec(
    "valid_passages",
    asset=AssetKey(["gold", "storm_passages"]),
    blocking=True,
    description="One row per hour, storm and city, within 25 km.",
)


def check_passages(rows: pl.DataFrame) -> AssetCheckResult:
    failing = {
        "duplicates": rows.height - rows.select(KEY).n_unique(),
        "too_far": rows.filter(~pl.col("distance_km").is_between(0, NEAR_KM)).height,
    }
    return AssetCheckResult(
        check_name=CHECK.name,
        passed=not any(failing.values()),
        severity=AssetCheckSeverity.ERROR,
        metadata=failing,
    )


def update(catalog: Catalog) -> MaterializeResult:  # type: ignore[type-arg]
    sync_table(catalog, STORM_PASSAGES)
    table = catalog.load_table(STORM_PASSAGES.identifier)
    tracks = load(catalog, STORM_TRACKS.identifier)
    current = tracks.current_snapshot() if tracks is not None else None
    nothing = MaterializeResult(  # type: ignore[var-annotated]
        metadata={"hours": 0}, check_results=[check_passages(pl.DataFrame(schema=SCHEMA))]
    )
    if tracks is None or current is None:
        return nothing
    snapshot = table.current_snapshot()
    known = snapshot.summary.additional_properties if snapshot and snapshot.summary else {}
    files = None
    if known.get(VERSION) == list_version():
        files = added_since(tracks, int(known[SNAPSHOT]))
    if files is None:
        files = [task.file for task in tracks.scan().plan_files()]
    hours = tracked_hours(tracks, files)
    if not hours:
        return nothing
    rows = read_passages(tracks, hours)
    check = check_passages(rows)
    if check.passed:
        months = sorted({month_of(h) for h in hours})
        in_months = " OR ".join(f"({_between('hour', *month)})" for month in months)
        old = _scan(table, in_months).select(pl.col(c).cast(t) for c, t in SCHEMA.items())
        kept = old.filter(~pl.col("hour").is_in(hours))
        table.overwrite(
            pl.concat([kept, rows]).sort(KEY).to_arrow().cast(table.schema().as_arrow()),
            overwrite_filter=in_months,
            snapshot_properties={
                SNAPSHOT: str(current.snapshot_id),
                VERSION: list_version(),
            },
        )
    return MaterializeResult(
        metadata={"hours": len(hours), "files": len(files), "rows": rows.height},
        check_results=[check],
    )


@asset(
    key=["gold", "storm_passages"],
    deps=[AssetKey(["gold", "storm_tracks"])],
    group_name="gold",
    pool="region-hourly",
    check_specs=[CHECK],
    description="Storms whose outline came within 25 km of a city with a page, per hour. Reads the "
    "hours tracked since the last run, and all of them when the list of cities changes.",
)
def storm_passages(lake: LakeResource) -> MaterializeResult:  # type: ignore[type-arg]
    return update(lake.catalog())
