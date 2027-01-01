"""Daily compaction of the storm tables: one file per closed day.

The catalog reads their whole history every hour, and each file costs three R2 reads."""

from collections import defaultdict
from datetime import date, timedelta
from itertools import batched

from dagster import (
    Backoff,
    DefaultScheduleStatus,
    OpExecutionContext,
    RetryPolicy,
    ScheduleDefinition,
    job,
    op,
)
from pyiceberg.expressions import AlwaysTrue
from pyiceberg.io.pyarrow import ArrowScan, _dataframe_to_data_files
from pyiceberg.table import FileScanTask, Table

from . import checks
from .resources import LakeResource
from .storm_levels import STORM_LEVELS
from .storm_names import STORM_NAMES
from .storms import STORM_TRACKS, STORMS

STORM_TABLES = (STORM_TRACKS, STORMS, STORM_LEVELS, STORM_NAMES)
# The first run has months to merge: no more days than this in memory.
DAYS_AT_ONCE = 10
EPOCH = date(1970, 1, 1)


def split_days(table: Table, before: date) -> dict[int, list[FileScanTask]]:
    """Files of the days before `before` held by several files."""
    days: dict[int, list[FileScanTask]] = defaultdict(list)
    for task in table.scan().plan_files():
        days[task.file.partition[0]].append(task)
    last = (before - EPOCH).days
    return {
        day: tasks
        for day, tasks in sorted(days.items())
        if day < last and len(tasks) > 1 and not any(task.delete_files for task in tasks)
    }


def compact(table: Table, before: date) -> tuple[int, int]:
    """Rewrites each of these days into one file; returns the days done and the files removed."""
    days = split_days(table, before)
    removed = 0
    for some in batched(days.values(), DAYS_AT_ONCE, strict=False):
        tasks = [task for day in some for task in day]
        metadata = table.metadata
        rows = ArrowScan(metadata, table.io, table.schema(), AlwaysTrue()).to_table(tasks)
        if rows.num_rows != sum(task.file.record_count for task in tasks):
            raise ValueError(f"{'.'.join(table.name())}: rows missing from the files read")
        # One overwrite snapshot: readers of appended rows do not see these as new.
        with table.transaction() as tx, tx.update_snapshot().overwrite() as snapshot:
            for task in tasks:
                snapshot.delete_data_file(task.file)
            for file in _dataframe_to_data_files(metadata, rows, table.io):
                snapshot.append_data_file(file)
        removed += len(tasks) - len(some)
    return len(days), removed


@op(
    # Never beside the catalog, which writes the same tables.
    pool="storm-tracks",
    retry_policy=RetryPolicy(max_retries=3, delay=30, backoff=Backoff.EXPONENTIAL),
)
def compact_storm_days(context: OpExecutionContext, lake: LakeResource) -> None:
    # Yesterday is left out: its storms can still change.
    before = checks.clock().date() - timedelta(days=1)
    catalog = lake.catalog()
    metadata = {}
    for definition in STORM_TABLES:
        days, removed = compact(catalog.load_table(definition.identifier), before)
        metadata[definition.name] = f"{days} days, {removed} files fewer"
    context.add_output_metadata(metadata)


@job(
    description="Merges the files of each closed day of the storm tables.",
    tags={"dagster/max_runtime": "3600"},
)
def storm_compaction() -> None:
    compact_storm_days()


storm_compaction_schedule = ScheduleDefinition(
    job=storm_compaction,
    cron_schedule="5 4 * * *",
    execution_timezone="UTC",
    default_status=DefaultScheduleStatus.RUNNING,
)
