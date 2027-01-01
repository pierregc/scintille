"""Code location `scintille_pipelines`."""

from dagster import (
    AssetSelection,
    DefaultScheduleStatus,
    Definitions,
    ScheduleDefinition,
    define_asset_job,
)

from .alerts import alert_on_failure
from .automation import (
    daily_gold,
    daily_gold_schedule,
    flash_grid,
    flash_grid_gaps,
    silver_changed,
)
from .backfill import silver_flashes_backfill
from .checks import DAILY, HOURLY, SILVER
from .city_feed import cities_feed
from .city_flashes import city_flashes
from .city_hourly import city_hourly
from .cyclones import cyclones_feed, cyclones_schedule, hourly_cyclones
from .flash_archive import (
    flash_archive,
    flash_archive_repair_schedule,
    flash_archive_schedule,
    hourly_flash_archive,
)
from .gold.assets import GOLD, daily_stats_feed
from .lineage import BRONZE, COUNTRIES, RAW
from .maintenance import DAILY_MAINTENANCE, WEEKLY_MAINTENANCE
from .ops_status import ops_status
from .region_feed import (
    hourly_regions,
    hourly_regions_schedule,
    region_files,
    region_files_schedule,
    region_index_feed,
    region_nights_feed,
    regions_feed,
)
from .region_hourly import region_hourly
from .resources import resources
from .silver_retention import silver_retention, silver_retention_schedule
from .source_hourly import source_hourly
from .storm_cells import storm_cells
from .storm_compaction import storm_compaction, storm_compaction_schedule
from .storm_levels import storm_levels
from .storm_names import storm_names
from .storm_passages import storm_passages
from .storm_publication import hourly_storm_catalog, storm_catalog, storm_catalog_schedule
from .storms import storm_tracks, storms

RUNNING = DefaultScheduleStatus.RUNNING

hourly_checks = define_asset_job("silver_hourly_checks", selection=AssetSelection.checks(*HOURLY))
daily_checks = define_asset_job(
    "silver_daily_checks", selection=AssetSelection.checks(*DAILY, *DAILY_MAINTENANCE)
)
weekly_maintenance = define_asset_job(
    "lake_weekly_maintenance", selection=AssetSelection.checks(*WEEKLY_MAINTENANCE)
)

defs = Definitions(
    assets=[
        RAW,
        BRONZE,
        COUNTRIES,
        storm_cells,
        storm_tracks,
        storms,
        storm_levels,
        storm_names,
        storm_catalog,
        flash_archive,
        cyclones_feed,
        SILVER,
        silver_flashes_backfill,
        *GOLD,
        daily_stats_feed,
        region_hourly,
        region_index_feed,
        city_hourly,
        source_hourly,
        region_nights_feed,
        city_flashes,
        storm_passages,
        cities_feed,
        regions_feed,
    ],
    asset_checks=[*HOURLY, *DAILY, *DAILY_MAINTENANCE, *WEEKLY_MAINTENANCE],
    jobs=[
        daily_gold,
        flash_grid,
        hourly_checks,
        daily_checks,
        weekly_maintenance,
        hourly_storm_catalog,
        hourly_flash_archive,
        hourly_cyclones,
        hourly_regions,
        region_files,
        silver_retention,
        storm_compaction,
    ],
    schedules=[
        daily_gold_schedule,
        storm_catalog_schedule,
        flash_archive_schedule,
        flash_archive_repair_schedule,
        cyclones_schedule,
        hourly_regions_schedule,
        region_files_schedule,
        silver_retention_schedule,
        storm_compaction_schedule,
        ScheduleDefinition(
            job=hourly_checks,
            cron_schedule="10 * * * *",
            execution_timezone="UTC",
            default_status=RUNNING,
        ),
        ScheduleDefinition(
            job=daily_checks,
            cron_schedule="0 2 * * *",
            execution_timezone="UTC",
            default_status=RUNNING,
        ),
        ScheduleDefinition(
            job=weekly_maintenance,
            cron_schedule="0 3 * * 0",
            execution_timezone="UTC",
            default_status=RUNNING,
        ),
    ],
    sensors=[silver_changed, flash_grid_gaps, alert_on_failure, ops_status],
    resources=resources(),
)
