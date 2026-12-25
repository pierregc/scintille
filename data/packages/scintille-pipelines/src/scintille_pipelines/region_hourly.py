"""`gold/region_hourly`: flashes per UTC hour, country and source, each flash counted once."""

from collections.abc import Collection, Iterable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

import polars as pl
from dagster import (
    AssetCheckResult,
    AssetCheckSeverity,
    AssetCheckSpec,
    AssetExecutionContext,
    AssetKey,
    Config,
    MaterializeResult,
    asset,
)
from pyiceberg.conversions import from_bytes
from pyiceberg.manifest import DataFile, ManifestContent
from pyiceberg.partitioning import PartitionField, PartitionSpec
from pyiceberg.schema import Schema
from pyiceberg.table import Table
from pyiceberg.transforms import MonthTransform
from pyiceberg.types import LongType, NestedField, StringType, TimestamptzType
from scintille_contract.models import SOURCE_VALUES
from scintille_ingest.ownership import outside_owner_zone
from scintille_lake.maintenance import MaintenancePolicy
from scintille_lake.migrate import sync_table
from scintille_lake.tables import FLASHES, gold_table

from .active_lake import EPOCH, read_files
from .geocoding import Borders
from .resources import LakeResource
from .storms import _between, _scan
from .tracking import HOUR, TIME

# Whole months are rewritten, so a month stays one small file and 30 days are read from two.
REGION_HOURLY = gold_table(
    "region_hourly",
    Schema(
        NestedField(1, "hour", TimestamptzType(), required=True),
        NestedField(2, "country_code", StringType(), required=True),
        NestedField(3, "source", StringType(), required=True),
        NestedField(4, "flashes", LongType(), required=True),
    ),
    PartitionSpec(PartitionField(1, 1000, MonthTransform(), "month")),
)
KEY = ("hour", "country_code", "source")
SCHEMA = pl.Schema(
    {"hour": TIME, "country_code": pl.String(), "source": pl.String(), "flashes": pl.Int64()}
)
FIELDS = ("event_time", "lat", "lon", "source", "quality")

SNAPSHOT = "scintille.silver-snapshot"
SINCE = "scintille.hours-since"
UNTIL = "scintille.hours-until"
OBSERVED = "scintille.observed."


@dataclass(frozen=True)
class Progress:
    """How far the table goes, kept in the summary of its last snapshot."""

    silver_snapshot: int
    since: datetime
    """First hour counted."""
    until: datetime
    """End of the last hour counted."""
    observed: dict[str, datetime]
    """Latest flash of each source in silver."""

    def properties(self) -> dict[str, str]:
        return {
            SNAPSHOT: str(self.silver_snapshot),
            SINCE: self.since.isoformat(),
            UNTIL: self.until.isoformat(),
            **{OBSERVED + source: t.isoformat() for source, t in sorted(self.observed.items())},
        }


def read_progress(table: Table) -> Progress | None:
    snapshot = table.current_snapshot()
    values = snapshot.summary.additional_properties if snapshot and snapshot.summary else {}
    if SNAPSHOT not in values:
        return None
    return Progress(
        silver_snapshot=int(values[SNAPSHOT]),
        since=datetime.fromisoformat(values[SINCE]),
        until=datetime.fromisoformat(values[UNTIL]),
        observed={
            key.removeprefix(OBSERVED): datetime.fromisoformat(value)
            for key, value in values.items()
            if key.startswith(OBSERVED)
        },
    )


@dataclass(frozen=True)
class Span:
    source: str
    first: datetime
    last: datetime


def utc_now() -> datetime:
    return datetime.now(UTC)


def floor_hour(t: datetime) -> datetime:
    return t.replace(minute=0, second=0, microsecond=0)


def floor_day(t: datetime) -> datetime:
    return t.replace(hour=0, minute=0, second=0, microsecond=0)


def span(table: Table, file: DataFile) -> Span | None:
    """Source and time range of a silver file, from its partition and column statistics."""
    field = table.schema().find_field("event_time").field_id
    source = [f.name for f in table.specs()[file.spec_id].fields].index("source")
    bounds = [(b or {}).get(field) for b in (file.lower_bounds, file.upper_bounds)]
    times = [
        EPOCH + timedelta(microseconds=int(from_bytes(TimestamptzType(), bound)))
        for bound in bounds
        if bound is not None
    ]
    return Span(str(file.partition[source]), *times) if len(times) == 2 else None


def live_files(table: Table, hours: Collection[datetime]) -> list[DataFile]:
    """Files that can hold flashes of these hours. A flash is never in silver before it happens,
    so the manifests older than the first hour are left unread."""
    snapshot = table.current_snapshot()
    if snapshot is None or not hours:
        return []
    first = min(hours)
    before = max(
        (
            s.sequence_number or 0
            for s in table.metadata.snapshots
            if s.timestamp_ms < first.timestamp() * 1000
        ),
        default=-1,
    )
    files = [
        entry.data_file
        for manifest in snapshot.manifests(table.io)
        if manifest.content == ManifestContent.DATA and manifest.sequence_number > before
        for entry in manifest.fetch_manifest_entry(table.io)
    ]
    wanted, end = set(hours), max(hours) + HOUR
    spans = [(file, span(table, file)) for file in files]
    return [f for f, s in spans if s is None or covered([s], first, end) & wanted]


def added_since(table: Table, snapshot_id: int) -> list[DataFile] | None:
    """Files of the rows added after a snapshot, compaction left out; None when the history no
    longer reaches it."""
    current = table.current_snapshot()
    if current is not None and current.snapshot_id == snapshot_id:
        return []
    scan = table.incremental_append_scan(from_snapshot_id_exclusive=snapshot_id)
    try:
        return [task.file for task in scan.plan_files()]
    except ValueError:
        return None


def hours_between(start: datetime, end: datetime) -> list[datetime]:
    return [start + i * HOUR for i in range(int((end - start) / HOUR))]


def covered(spans: Iterable[Span], start: datetime, end: datetime) -> set[datetime]:
    """Hours of [start, end) with rows in these files."""
    out: set[datetime] = set()
    for s in spans:
        first, last = max(floor_hour(s.first), start), min(floor_hour(s.last) + HOUR, end)
        out.update(hours_between(first, last))
    return out


def ranges(hours: Sequence[datetime]) -> list[tuple[datetime, datetime]]:
    """Sorted hours as contiguous [start, end) ranges."""
    out: list[tuple[datetime, datetime]] = []
    for hour in hours:
        if out and out[-1][1] == hour:
            out[-1] = (out[-1][0], hour + HOUR)
        else:
            out.append((hour, hour + HOUR))
    return out


def count_file(flashes: pl.DataFrame, hours: Sequence[datetime]) -> pl.DataFrame:
    """Flashes per hour, country and source, without those another satellite sees better."""
    rows = flashes.filter(~outside_owner_zone()).select(
        pl.col("event_time").cast(TIME).dt.truncate("1h").alias("hour"),
        pl.col("source").cast(pl.String),
        "lat",
        "lon",
    )
    rows = rows.filter(pl.col("hour").is_in(list(hours)))
    codes = Borders.load().locate(rows["lat"].to_numpy(), rows["lon"].to_numpy())
    return (
        rows.with_columns(country_code=pl.Series(codes.tolist(), dtype=pl.String))
        .drop_nulls("country_code")
        .group_by(KEY)
        .agg(pl.len().cast(pl.Int64).alias("flashes"))
        .select(SCHEMA.names())
    )


def count_hours(table: Table, hours: Sequence[datetime]) -> tuple[pl.DataFrame, int]:
    """Counts of these hours, and how many silver files they took."""
    row_filter = " OR ".join(f"({_between('event_time', *r)})" for r in ranges(hours))
    files = live_files(table, hours)
    parts = read_files(table, files, FIELDS, row_filter, lambda df: count_file(df, hours))
    counts = pl.concat([pl.DataFrame(schema=SCHEMA), *(part for _, part in parts)])
    return counts.group_by(KEY).agg(pl.col("flashes").sum()).sort(KEY), len(files)


def next_month(t: datetime) -> datetime:
    return (t.replace(day=1) + timedelta(days=32)).replace(day=1)


def replace_hours(
    table: Table, hours: Sequence[datetime], counts: pl.DataFrame, progress: Progress
) -> None:
    months = _between("hour", floor_day(hours[0]).replace(day=1), next_month(floor_day(hours[-1])))
    kept = _scan(table, months).cast(SCHEMA).filter(~pl.col("hour").is_in(list(hours)))
    rows = pl.concat([kept, counts]).sort(KEY)
    table.overwrite(
        rows.to_arrow().cast(table.schema().as_arrow()),
        overwrite_filter=months,
        snapshot_properties=progress.properties(),
    )


@dataclass(frozen=True)
class Plan:
    hours: list[datetime]
    progress: Progress


def _spans(table: Table, files: Iterable[DataFile]) -> list[Span]:
    return [s for file in files if (s := span(table, file)) is not None]


def plan(
    silver: Table,
    last: Progress | None,
    now: datetime,
    retention_days: int,
    rebuild: bool = False,
) -> Plan | None:
    """The hours finished since the last run and those that received late flashes; every hour
    silver still has on the first run, or when silver's history no longer reaches the last one."""
    snapshot = silver.current_snapshot()
    if snapshot is None:
        return None
    until = floor_hour(now)
    oldest = floor_day(until - HOUR) - timedelta(days=retention_days - 1)
    files = None if last is None or rebuild else added_since(silver, last.silver_snapshot)
    if last is None or files is None:
        spans = _spans(silver, live_files(silver, hours_between(oldest, until + HOUR)))
        start = max(oldest, floor_day(min((s.first for s in spans), default=until)))
        hours = hours_between(start, until)
    else:
        spans = _spans(silver, files)
        start = oldest
        late = covered(spans, oldest, until)
        hours = sorted(late.union(hours_between(max(oldest, last.until), until)))
    observed = dict(last.observed) if last else {}
    for s in spans:
        observed[s.source] = max(observed.get(s.source, s.last), s.last)
    # A longer stop than silver's retention leaves a hole: the history starts again after it.
    since = last.since if last is not None and last.until >= oldest else start
    return Plan(hours, Progress(snapshot.snapshot_id, since, until, observed))


CHECK = AssetCheckSpec(
    "valid_regions",
    asset=AssetKey(["gold", "region_hourly"]),
    blocking=True,
    description="One row per hour, country and source, with a known country and a positive count.",
)


def check_counts(counts: pl.DataFrame) -> AssetCheckResult:
    failing = {
        "duplicates": counts.height - counts.select(KEY).n_unique(),
        "not_positive": counts.filter(pl.col("flashes") <= 0).height,
        "unknown_country": counts.filter(
            ~pl.col("country_code").is_in(Borders.load().codes.tolist())
        ).height,
        "unknown_source": counts.filter(~pl.col("source").is_in(SOURCE_VALUES)).height,
    }
    return AssetCheckResult(
        check_name=CHECK.name,
        passed=not any(failing.values()),
        severity=AssetCheckSeverity.ERROR,
        metadata=failing,
    )


class RegionHourlyConfig(Config):
    """`rebuild` counts every hour silver still has again, after a change of the borders."""

    rebuild: bool = False


@asset(
    key=["gold", "region_hourly"],
    deps=[AssetKey(["silver", "flashes"])],
    group_name="gold",
    pool="region-hourly",
    check_specs=[CHECK],
    description="Flashes per UTC hour, country and source, each flash once. Reads the hours that "
    "changed in silver since the last run.",
)
def region_hourly(
    context: AssetExecutionContext, config: RegionHourlyConfig, lake: LakeResource
) -> MaterializeResult:  # type: ignore[type-arg]
    catalog = lake.catalog()
    sync_table(catalog, REGION_HOURLY)
    table = catalog.load_table(REGION_HOURLY.identifier)
    silver = catalog.load_table(FLASHES.identifier)
    retention_days = MaintenancePolicy.from_env().silver_retention_days
    planned = plan(silver, read_progress(table), utc_now(), retention_days, config.rebuild)
    if planned is None or not planned.hours:
        empty = check_counts(pl.DataFrame(schema=SCHEMA))
        return MaterializeResult(metadata={"hours": 0}, check_results=[empty])
    counts, files = count_hours(silver, planned.hours)
    check = check_counts(counts)
    if check.passed:
        replace_hours(table, planned.hours, counts, planned.progress)
    return MaterializeResult(
        metadata={
            "hours": len(planned.hours),
            "first_hour": planned.hours[0].isoformat(),
            "until": planned.progress.until.isoformat(),
            "silver_files": files,
            "flashes": int(counts["flashes"].sum()),
        },
        check_results=[check],
    )
