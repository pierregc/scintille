from datetime import UTC, datetime
from pathlib import Path

import duckdb
import pyarrow as pa
import pytest
import yaml  # type: ignore[import-untyped]
from dagster import (
    DagsterInstance,
    DagsterRunStatus,
    DefaultScheduleStatus,
    DefaultSensorStatus,
    EnvVar,
    RunRequest,
    RunsFilter,
    SkipReason,
    build_schedule_context,
    build_sensor_context,
)
from pyiceberg.catalog import Catalog
from pyiceberg.catalog.sql import SqlCatalog
from scintille_lake.migrate import migrate
from scintille_lake.tables import FLASHES
from scintille_pipelines import automation
from scintille_pipelines.alerts import failure_payload
from scintille_pipelines.definitions import defs
from scintille_pipelines.gold.assets import daily
from scintille_pipelines.resources import LakeResource, env_or


class SqliteLake(LakeResource):
    """The lake resource on a throwaway SQLite catalog."""

    path: str

    def catalog(self) -> Catalog:
        return SqlCatalog(
            "test", uri=f"sqlite:///{self.path}/catalog.db", warehouse=f"file://{self.path}"
        )


def add_flashes(catalog: Catalog, sources: list[str], when: datetime) -> None:
    table = catalog.load_table(FLASHES.identifier)
    rows = [
        {
            "flash_id": f"{i:032x}",
            "source": source,
            "product_file": "test.nc",
            "native_flash_id": i,
            "event_time": when,
            "ingest_time": when,
            "lat": 0.0,
            "lon": 0.0,
            "energy_raw": 1.0,
            "energy_unit": "J",
            "intensity": 0.5,
            "area_km2": 100.0,
            "duration_ms": 200.0,
            "quality": [],
            "parser_version": "test",
            "calibration_version": "test",
        }
        for i, source in enumerate(sources)
    ]
    table.append(pa.Table.from_pylist(rows, schema=table.schema().as_arrow()))


@pytest.fixture
def lake(tmp_path: Path) -> SqliteLake:
    resource = SqliteLake(path=str(tmp_path))
    catalog = resource.catalog()
    migrate(catalog)
    day = datetime(2026, 7, 15, 18, tzinfo=UTC)
    add_flashes(catalog, ["glm-east", "glm-east", "mtg-li"], day)
    add_flashes(catalog, ["glm-west"], datetime(2026, 7, 16, 1, tzinfo=UTC))
    return resource


def test_code_location_loads() -> None:
    repo = defs.get_repository_def()
    assert repo.get_job("daily_gold")
    assert {s.name for s in repo.schedule_defs} == {
        "daily_gold_schedule",
        "storm_catalog_schedule",
        "flash_archive_schedule",
        "flash_archive_repair_schedule",
        "silver_hourly_checks_schedule",
        "silver_daily_checks_schedule",
        "lake_weekly_maintenance_schedule",
        "silver_retention_schedule",
        "storm_compaction_schedule",
        "hourly_cyclones_schedule",
        "hourly_regions_schedule",
        "region_files_schedule",
    }
    assert {s.name for s in repo.sensor_defs} == {
        "silver_changed",
        "flash_grid_gaps",
        "alert_on_failure",
        "ops_status",
    }


def test_failure_payload() -> None:
    payload = failure_payload("daily_gold", "0123456789abcdef", "boom")
    assert payload["text"] == "Scintille: run 01234567 of daily_gold failed"
    assert payload["error"] == "boom"


def test_secrets_come_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCINTILLE_POSTGRES_DSN", "postgresql://secret")
    assert isinstance(env_or("SCINTILLE_POSTGRES_DSN", "x"), EnvVar)
    monkeypatch.delenv("SCINTILLE_POSTGRES_DSN")
    assert env_or("SCINTILLE_POSTGRES_DSN", "x") == "x"


MIDDAY = datetime(2026, 7, 16, 12, tzinfo=UTC)
QUEUED = DagsterRunStatus.QUEUED


def test_sensor_requests_the_open_day(lake: SqliteLake, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(automation, "utc_now", lambda: MIDDAY)
    context = build_sensor_context(instance=DagsterInstance.ephemeral(), resources={"lake": lake})
    request = automation.silver_changed(context)
    assert isinstance(request, RunRequest)
    assert request.partition_key == "2026-07-16"
    assert "2026-07-16" in daily.get_partition_keys(current_time=MIDDAY)


def test_sensor_waits_while_a_gold_run_is_queued(
    lake: SqliteLake, monkeypatch: pytest.MonkeyPatch
) -> None:
    instance = DagsterInstance.ephemeral()

    def get_runs(filters: RunsFilter | None = None, limit: int | None = None) -> list[object]:
        queued = filters and filters.job_name == "daily_gold" and filters.statuses == [QUEUED]
        return [object()] if queued else []

    monkeypatch.setattr(instance, "get_runs", get_runs)
    context = build_sensor_context(instance=instance, resources={"lake": lake})
    assert isinstance(automation.silver_changed(context), SkipReason)
    assert context.cursor is None


def test_grid_fills_the_closed_days_silver_still_has(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(automation, "utc_now", lambda: MIDDAY)
    instance = DagsterInstance.ephemeral()
    monkeypatch.setattr(instance, "get_materialized_partitions", lambda key: {"2026-07-10"})
    requests = automation.flash_grid_gaps(build_sensor_context(instance=instance))
    assert isinstance(requests, list)
    days = [r.partition_key for r in requests]
    assert (days[0], days[-1], len(days)) == ("2026-06-25", "2026-07-14", 19)
    assert "2026-07-10" not in days
    monkeypatch.setattr(
        instance, "get_materialized_partitions", lambda key: set(days) | {"2026-07-10"}
    )
    assert isinstance(
        automation.flash_grid_gaps(build_sensor_context(instance=instance)), SkipReason
    )


def test_schedule_requests_the_last_closed_day() -> None:
    tick = datetime(2026, 7, 16, 1, 30, tzinfo=UTC)
    request = automation.daily_gold_schedule(build_schedule_context(scheduled_execution_time=tick))
    assert isinstance(request, RunRequest)
    assert request.partition_key == "2026-07-15"


def test_schedules_and_sensors_start_running() -> None:
    repo = defs.get_repository_def()
    assert {
        s.name for s in repo.schedule_defs if s.default_status != DefaultScheduleStatus.RUNNING
    } == {"storm_catalog_schedule"}
    assert {
        s.name for s in repo.sensor_defs if s.default_status != DefaultSensorStatus.RUNNING
    } == set()


def test_dagster_storage_uses_psycopg2_on_the_vps() -> None:
    compose = Path(__file__).parents[4] / "infra/compose/compose.yaml"
    env = yaml.safe_load(compose.read_text())["x-pipelines"]["environment"]
    assert env["DAGSTER_POSTGRES_URL"].startswith("postgresql+psycopg2://")
    assert env["SCINTILLE_POSTGRES_DSN"].startswith("postgresql://")


def test_gold_runs_two_steps_at_a_time() -> None:
    job = defs.resolve_job_def("daily_gold")
    assert job.partitioned_config is not None
    config = job.partitioned_config.get_run_config_for_partition_key("2026-07-16")
    assert config["execution"]["config"]["multiprocess"]["max_concurrent"] == 2


def test_gold_duckdb_is_bounded() -> None:
    with duckdb.connect(config=LakeResource().duckdb_settings()) as con:
        row = con.execute(
            "SELECT current_setting('threads'), current_setting('memory_limit')"
        ).fetchone()
    assert row == (4, "953.6 MiB")


def test_runs_hand_memory_back_within_a_limit() -> None:
    compose = yaml.safe_load((Path(__file__).parents[4] / "infra/compose/compose.yaml").read_text())
    lean = compose["x-lean-memory"]
    for name in ("dagster-daemon", "clouds", "active-storms"):
        service = compose["services"][name]
        assert lean.items() <= service["environment"].items(), name
        assert service["mem_limit"], name
    assert "SCINTILLE_POSTGRES_DSN" in compose["services"]["dagster-daemon"]["environment"]
