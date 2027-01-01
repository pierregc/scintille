"""Schedule and sensor for the gold assets."""

from datetime import UTC, datetime, timedelta

from dagster import (
    DagsterRunStatus,
    DefaultScheduleStatus,
    DefaultSensorStatus,
    RunRequest,
    RunsFilter,
    ScheduleEvaluationContext,
    SensorEvaluationContext,
    SkipReason,
    define_asset_job,
    schedule,
    sensor,
)
from scintille_lake.maintenance import MaintenancePolicy
from scintille_lake.tables import FLASHES

from .gold.assets import GOLD, daily_stats_feed, model_key
from .gold.models import FLASH_GRID_HOURLY
from .resources import LakeResource

# Two steps at a time: each holds a DuckDB, and the run shares the VPS with clouds and the catalog.
daily_gold = define_asset_job(
    "daily_gold",
    selection=[*GOLD, daily_stats_feed],
    config={"execution": {"config": {"multiprocess": {"max_concurrent": 2}}}},
)

GRID_KEY = model_key(FLASH_GRID_HOURLY)
flash_grid = define_asset_job("flash_grid", selection=[GRID_KEY])


def utc_now() -> datetime:
    return datetime.now(UTC)


def open_day(now: datetime) -> str:
    return now.astimezone(UTC).date().isoformat()


def closed_day(now: datetime) -> str:
    return (now.astimezone(UTC).date() - timedelta(days=1)).isoformat()


@schedule(
    job=daily_gold,
    cron_schedule="30 1 * * *",
    execution_timezone="UTC",
    default_status=DefaultScheduleStatus.RUNNING,
)
def daily_gold_schedule(context: ScheduleEvaluationContext) -> RunRequest:
    """Yesterday's partition, once late files have landed."""
    day = closed_day(context.scheduled_execution_time or utc_now())
    return RunRequest(run_key=day, partition_key=day)


@sensor(job=daily_gold, minimum_interval_seconds=3600, default_status=DefaultSensorStatus.RUNNING)
def silver_changed(context: SensorEvaluationContext, lake: LakeResource) -> RunRequest | SkipReason:
    """Rebuilds today's gold and feed when silver.flashes gets a new snapshot."""
    snapshot = lake.catalog().load_table(FLASHES.identifier).current_snapshot()
    if snapshot is None:
        return SkipReason("silver.flashes is empty")
    snapshot_id = str(snapshot.snapshot_id)
    if snapshot_id == context.cursor:
        return SkipReason("no new snapshot")
    # A queued run will read this snapshot anyway; the cursor stays so the next tick catches up.
    queued = RunsFilter(job_name=daily_gold.name, statuses=[DagsterRunStatus.QUEUED])
    if context.instance.get_runs(queued, limit=1):
        return SkipReason("a gold run is already queued")
    context.update_cursor(snapshot_id)
    return RunRequest(run_key=snapshot_id, partition_key=open_day(utc_now()))


@sensor(job=flash_grid, minimum_interval_seconds=3600, default_status=DefaultSensorStatus.RUNNING)
def flash_grid_gaps(context: SensorEvaluationContext) -> list[RunRequest] | SkipReason:
    """Fills the closed days the grid misses while silver still has them, oldest first."""
    today = utc_now().astimezone(UTC).date()
    kept = MaintenancePolicy.from_env().silver_retention_days
    days = [(today - timedelta(days=n)).isoformat() for n in range(kept, 1, -1)]
    done = context.instance.get_materialized_partitions(GRID_KEY)
    missing = [day for day in days if day not in done]
    if not missing:
        return SkipReason("no day missing")
    # Behind the hourly runs in the queue.
    tags = {"dagster/priority": "-1"}
    return [RunRequest(run_key=f"grid-{day}", partition_key=day, tags=tags) for day in missing]
