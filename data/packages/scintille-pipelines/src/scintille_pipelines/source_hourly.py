"""`gold/source_hourly`: flashes per UTC hour and satellite, and whether it was sending any."""

from collections.abc import Sequence
from datetime import datetime

import polars as pl
from dagster import AssetCheckSpec, AssetKey, MaterializeResult, asset
from pyiceberg.partitioning import PartitionField, PartitionSpec
from pyiceberg.schema import Schema
from pyiceberg.transforms import MonthTransform
from pyiceberg.types import LongType, NestedField, StringType, TimestamptzType
from scintille_contract.models import SOURCE_VALUES
from scintille_lake.tables import gold_table

from .hourly_table import HourlyTable, month_of
from .region_hourly import utc_now
from .resources import LakeResource
from .tracking import TIME

KEY = ("hour", "source")
#: Ten minutes, the length of an MTG LI product. No satellite is quiet that long: the calmest slot
#: of December 2026 has 13 flashes.
SLOTS = tuple(f"slot{i}" for i in range(6))
SLOT_MS = 10 * 60 * 1000
SCHEMA = pl.Schema(
    {
        "hour": TIME,
        "source": pl.String(),
        "flashes": pl.Int64(),
        **dict.fromkeys(SLOTS, pl.Int64()),
    }
)


def count_file(flashes: pl.DataFrame, hours: Sequence[datetime]) -> pl.DataFrame:
    slot = (pl.col("event_time") - pl.col("hour")).dt.total_milliseconds() // SLOT_MS
    return (
        flashes.select(pl.col("event_time").cast(TIME), pl.col("source").cast(pl.String))
        .with_columns(hour=pl.col("event_time").dt.truncate("1h"))
        .filter(pl.col("hour").is_in(list(hours)))
        .group_by(KEY)
        .agg(
            pl.len().cast(pl.Int64).alias("flashes"),
            *((slot == i).sum().cast(pl.Int64).alias(name) for i, name in enumerate(SLOTS)),
        )
        .select(SCHEMA.names())
    )


SOURCE_HOURLY = HourlyTable(
    table=gold_table(
        "source_hourly",
        Schema(
            NestedField(1, "hour", TimestamptzType(), required=True),
            NestedField(2, "source", StringType(), required=True),
            NestedField(3, "flashes", LongType(), required=True),
            *(NestedField(4 + i, slot, LongType(), required=True) for i, slot in enumerate(SLOTS)),
        ),
        PartitionSpec(PartitionField(1, 1000, MonthTransform(), "month")),
    ),
    key=KEY,
    schema=SCHEMA,
    partition=month_of,
    count=count_file,
    merge=lambda parts: parts.group_by(KEY).agg(pl.col("flashes", *SLOTS).sum()),
    check=AssetCheckSpec(
        "valid_sources",
        asset=AssetKey(["gold", "source_hourly"]),
        blocking=True,
        description="One row per hour and known source; the ten-minute slots add up.",
    ),
    failing=lambda rows: {
        "unknown_source": rows.filter(~pl.col("source").is_in(SOURCE_VALUES)).height,
        "inconsistent": rows.filter(pl.col("flashes") != pl.sum_horizontal(SLOTS)).height,
    },
)


@asset(
    key=["gold", "source_hourly"],
    deps=[AssetKey(["silver", "flashes"])],
    group_name="gold",
    pool="region-hourly",
    check_specs=[SOURCE_HOURLY.check],
    description="Flashes per UTC hour and satellite, by ten minutes: an empty slot means that "
    "nothing was received, long before the day is measured.",
)
def source_hourly(lake: LakeResource) -> MaterializeResult:  # type: ignore[type-arg]
    return SOURCE_HOURLY.update(lake.catalog(), utc_now())
