"""`gold/city_flashes`: the flashes around the cities with a page, for the maps of their nights."""

import hashlib
from collections.abc import Sequence
from datetime import datetime, timedelta

import numpy as np
import polars as pl
from dagster import AssetCheckSpec, AssetKey, MaterializeResult, asset
from pyiceberg.partitioning import PartitionField, PartitionSpec
from pyiceberg.schema import Schema
from pyiceberg.transforms import DayTransform
from pyiceberg.types import DoubleType, LongType, NestedField, TimestamptzType
from scintille_contract.cities import city_list
from scintille_ingest.ownership import outside_owner_zone
from scintille_lake.tables import gold_table

from .geocoding import EARTH_RADIUS_KM, _unit
from .hourly_table import HourlyTable, day_of
from .region_hourly import utc_now
from .resources import LakeResource
from .tracking import TIME

MAP_KM = 60.0
#: 30 local days and the one under way, wherever they start.
KEPT = timedelta(days=32)
SCHEMA = pl.Schema(
    {
        "hour": TIME,
        "city_id": pl.Int64(),
        "event_time": TIME,
        "lat": pl.Float64(),
        "lon": pl.Float64(),
    }
)


def count_file(flashes: pl.DataFrame, hours: Sequence[datetime]) -> pl.DataFrame:
    cities = city_list().cities
    rows = (
        flashes.filter(~outside_owner_zone())
        .select(pl.col("event_time").cast(TIME), "lat", "lon")
        .with_columns(hour=pl.col("event_time").dt.truncate("1h"))
        .filter(pl.col("hour").is_in(list(hours)))
    )
    centres = _unit(np.array([c.lat for c in cities]), np.array([c.lon for c in cities]))
    towards = _unit(rows["lat"].to_numpy(), rows["lon"].to_numpy()) @ centres.T
    flash, city = np.nonzero(towards >= np.cos(MAP_KM / EARTH_RADIUS_KM))
    ids = np.array([c.id for c in cities])
    found: pl.DataFrame = rows[flash]
    return found.with_columns(city_id=pl.Series(ids[city], dtype=pl.Int64)).select(SCHEMA.names())


def list_version() -> str:
    """Changes with the cities, so that a new one gets the days silver still has."""
    places = [(c.id, c.lat, c.lon) for c in city_list().cities]
    return hashlib.sha256(repr(sorted(places)).encode()).hexdigest()[:16]


CITY_FLASHES = HourlyTable(
    table=gold_table(
        "city_flashes",
        Schema(
            NestedField(1, "hour", TimestamptzType(), required=True),
            NestedField(2, "city_id", LongType(), required=True),
            NestedField(3, "event_time", TimestamptzType(), required=True),
            NestedField(4, "lat", DoubleType(), required=True),
            NestedField(5, "lon", DoubleType(), required=True),
        ),
        PartitionSpec(PartitionField(1, 1000, DayTransform(), "day")),
    ),
    key=("city_id", "event_time", "lat", "lon"),
    schema=SCHEMA,
    partition=day_of,
    count=count_file,
    merge=lambda parts: parts.unique(),
    check=AssetCheckSpec(
        "valid_city_flashes",
        asset=AssetKey(["gold", "city_flashes"]),
        blocking=True,
        description="Every flash belongs to a city with a page.",
    ),
    failing=lambda rows: {
        "unknown_city": rows.filter(
            ~pl.col("city_id").is_in([c.id for c in city_list().cities])
        ).height
    },
    version=list_version(),
    kept=KEPT,
)


@asset(
    key=["gold", "city_flashes"],
    deps=[AssetKey(["silver", "flashes"])],
    group_name="gold",
    pool="region-hourly",
    check_specs=[CITY_FLASHES.check],
    description="Time and place of the flashes within 60 km of the cities with a page, for "
    "32 days. Counts every hour silver has again when the list of cities changes.",
)
def city_flashes(lake: LakeResource) -> MaterializeResult:  # type: ignore[type-arg]
    return CITY_FLASHES.update(lake.catalog(), utc_now())
