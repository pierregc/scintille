"""`gold/city_hourly`: flashes per UTC hour around every city, each flash counted once."""

from collections.abc import Sequence
from datetime import datetime

import numpy as np
import polars as pl
from dagster import AssetCheckSpec, AssetKey, Config, MaterializeResult, asset
from pyiceberg.partitioning import PartitionField, PartitionSpec
from pyiceberg.schema import Schema
from pyiceberg.transforms import DayTransform
from pyiceberg.types import IntegerType, LongType, NestedField, TimestamptzType
from scintille_ingest.ownership import outside_owner_zone
from scintille_lake.tables import gold_table
from scipy.spatial import cKDTree  # type: ignore[import-untyped]

from .cities import NEAR_KM, WIDE_KM, Cities, chord
from .geocoding import _unit
from .hourly_table import HourlyTable, day_of
from .region_hourly import utc_now
from .resources import LakeResource
from .tracking import TIME

QUARTERS = ("q1", "q2", "q3", "q4")
QUARTER_MS = 15 * 60 * 1000
KEY = ("hour", "city_id")
SCHEMA = pl.Schema(
    {
        "hour": TIME,
        "city_id": pl.Int64(),
        **dict.fromkeys(("near", "wide", *QUARTERS), pl.Int32()),
        "first_near": TIME,
        "last_near": TIME,
    }
)
# Flashes paired with cities at once: one is within reach of a few cities, of 200 around Jakarta.
SLICE = 100_000


def pairs(flashes: pl.DataFrame) -> pl.DataFrame:
    """Counts per hour and city of these flashes."""
    cities = Cities.load()
    tree = cKDTree(_unit(flashes["lat"].to_numpy(), flashes["lon"].to_numpy()))
    found = tree.sparse_distance_matrix(cities.tree, chord(WIDE_KM), output_type="coo_matrix")
    near = pl.col("near")
    time = pl.col("event_time").filter(near)
    quarter = (pl.col("event_time") - pl.col("hour")).dt.total_milliseconds() // QUARTER_MS
    reached: pl.DataFrame = flashes.select("event_time", "hour")[found.row]
    return (
        reached.with_columns(
            city_id=pl.Series(cities.ids[found.col], dtype=pl.Int64),
            near=pl.Series(found.data <= chord(NEAR_KM), dtype=pl.Boolean),
        )
        .group_by(KEY)
        .agg(
            near.sum().cast(pl.Int32),
            pl.len().cast(pl.Int32).alias("wide"),
            *(
                (near & (quarter == i)).sum().cast(pl.Int32).alias(q)
                for i, q in enumerate(QUARTERS)
            ),
            first_near=time.min(),
            last_near=time.max(),
        )
        .select(SCHEMA.names())
    )


def merge(parts: pl.DataFrame) -> pl.DataFrame:
    return parts.group_by(KEY).agg(
        pl.col("near", "wide", *QUARTERS).sum(),
        pl.col("first_near").min(),
        pl.col("last_near").max(),
    )


def count_file(flashes: pl.DataFrame, hours: Sequence[datetime]) -> pl.DataFrame:
    """Flashes per hour and city, without those another satellite sees better."""
    rows = (
        flashes.filter(~outside_owner_zone())
        .select(pl.col("event_time").cast(TIME), "lat", "lon")
        .with_columns(hour=pl.col("event_time").dt.truncate("1h"))
        .filter(pl.col("hour").is_in(list(hours)))
    )
    slices = [pairs(part) for part in rows.iter_slices(SLICE) if part.height]
    return CITY_HOURLY.merged(slices)


def failing(rows: pl.DataFrame) -> dict[str, int]:
    near = pl.col("near")
    inconsistent = rows.filter(
        (near != pl.sum_horizontal(QUARTERS))
        | (near > pl.col("wide"))
        | (pl.col("wide") <= 0)
        | (pl.col("first_near").is_null() != (near == 0))
    )
    unknown = ~np.isin(rows["city_id"].to_numpy(), Cities.load().ids)
    return {"unknown_city": int(unknown.sum()), "inconsistent": inconsistent.height}


# Kept for good: a row only exists for a city with lightning, about 0.15 MB a day in all.
CITY_HOURLY = HourlyTable(
    table=gold_table(
        "city_hourly",
        Schema(
            NestedField(1, "hour", TimestamptzType(), required=True),
            NestedField(2, "city_id", LongType(), required=True),
            NestedField(3, "near", IntegerType(), required=True),
            NestedField(4, "wide", IntegerType(), required=True),
            *(NestedField(5 + i, q, IntegerType(), required=True) for i, q in enumerate(QUARTERS)),
            NestedField(9, "first_near", TimestamptzType(), required=False),
            NestedField(10, "last_near", TimestamptzType(), required=False),
        ),
        PartitionSpec(PartitionField(1, 1000, DayTransform(), "day")),
    ),
    key=KEY,
    schema=SCHEMA,
    partition=day_of,
    count=count_file,
    merge=merge,
    check=AssetCheckSpec(
        "valid_cities",
        asset=AssetKey(["gold", "city_hourly"]),
        blocking=True,
        description="One row per hour and known city; the quarters add up to the flashes within "
        "25 km, themselves among those within 50 km.",
    ),
    failing=failing,
)


class CityHourlyConfig(Config):
    """`rebuild` counts every hour silver still has again, after a change of the cities."""

    rebuild: bool = False


@asset(
    key=["gold", "city_hourly"],
    deps=[AssetKey(["silver", "flashes"])],
    group_name="gold",
    pool="region-hourly",
    check_specs=[CITY_HOURLY.check],
    description="Flashes within 25 and 50 km of every city of 15,000 people or more, per UTC hour, "
    "each flash once. Reads the hours that changed in silver since the last run.",
)
def city_hourly(config: CityHourlyConfig, lake: LakeResource) -> MaterializeResult:  # type: ignore[type-arg]
    return CITY_HOURLY.update(lake.catalog(), utc_now(), config.rebuild)
