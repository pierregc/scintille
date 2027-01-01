from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import polars as pl
import pytest
from pyiceberg.catalog import Catalog
from pyiceberg.catalog.sql import SqlCatalog
from pyiceberg.table import Table
from scintille_lake.migrate import migrate, sync_table
from scintille_pipelines import checks
from scintille_pipelines.region_hourly import added_since
from scintille_pipelines.resources import LakeResource
from scintille_pipelines.storm_compaction import STORM_TABLES, compact, storm_compaction
from scintille_pipelines.storm_publication import tracks_of
from scintille_pipelines.storms import STORM_TRACKS

T0 = datetime(2026, 7, 1, tzinfo=UTC)
HOUR = timedelta(hours=1)
DAYS = 12


class SqliteLake(LakeResource):
    path: str

    def catalog(self) -> Catalog:
        return SqlCatalog(
            "test", uri=f"sqlite:///{self.path}/catalog.db", warehouse=f"file://{self.path}"
        )


def step(hour: int, storm: int) -> dict[str, object]:
    """Hour `hour` of a storm that started at hour `storm`."""
    start = T0 + hour * HOUR
    return {
        "storm_id": f"storm-{storm}",
        "storm_start": T0 + storm * HOUR,
        "window_start": start,
        "window_end": start + HOUR,
        "cell_id": f"cell-{hour}-{storm}",
        "merged": [],
        "t_start": start,
        "t_end": start + HOUR,
        "flash_count": 5,
        "hour_flash_count": 5,
        **dict.fromkeys(("lat", "lon", "west", "south", "east", "north", "area_km2"), 1.0),
        "hull": "POLYGON EMPTY",
        "sources": ["glm-east"],
        "params": "test",
    }


@pytest.fixture
def lake(tmp_path: Path) -> SqliteLake:
    resource = SqliteLake(path=str(tmp_path))
    catalog = resource.catalog()
    migrate(catalog)
    for table in STORM_TABLES:
        sync_table(catalog, table)
    return resource


def tracks(lake: SqliteLake, every: int = 6) -> Table:
    """A file every six hours, with a storm that starts and the one that started before it."""
    table = lake.catalog().load_table(STORM_TRACKS.identifier)
    schema = table.schema().as_arrow()
    for hour in range(0, DAYS * 24, every):
        rows = [step(hour, hour), *([step(hour, hour - every)] if hour else [])]
        table.append(
            pl.DataFrame(rows, infer_schema_length=None)
            .pipe(fill, schema.names)
            .to_arrow()
            .cast(schema)
        )
    return table


def fill(df: pl.DataFrame, names: list[str]) -> pl.DataFrame:
    missing = [pl.lit(None, pl.String).alias(n) for n in names if n not in df.columns]
    return (
        df.with_columns(missing)
        .with_columns(pl.col("merged").cast(pl.List(pl.String)))
        .select(names)
    )


def rows(table: Table) -> pl.DataFrame:
    df = pl.from_arrow(table.scan().to_arrow())
    assert isinstance(df, pl.DataFrame)
    return df.sort("window_start", "storm_id")


def files(table: Table) -> dict[date, int]:
    days: dict[date, int] = {}
    for task in table.scan().plan_files():
        day = date(1970, 1, 1) + timedelta(days=task.file.partition[0])
        days[day] = days.get(day, 0) + 1
    return days


def test_closed_days_become_one_file_with_the_same_rows(lake: SqliteLake) -> None:
    table = tracks(lake)
    before, snapshot = rows(table), table.current_snapshot()
    assert snapshot is not None
    open_day = (T0 + timedelta(days=DAYS - 1)).date()
    assert compact(table, open_day) == (DAYS - 1, (DAYS - 1) * 3)
    assert rows(table).equals(before)
    counts = files(table)
    assert counts.pop(open_day) == 4
    assert set(counts.values()) == {1} and len(counts) == DAYS - 1
    # Readers of new rows, such as the storm passages near cities, see none.
    assert added_since(table, snapshot.snapshot_id) == []
    assert compact(table, open_day) == (0, 0)


def test_the_job_leaves_yesterday_and_today(
    lake: SqliteLake, monkeypatch: pytest.MonkeyPatch
) -> None:
    table = tracks(lake)
    now = T0 + timedelta(days=DAYS - 1, hours=4)
    monkeypatch.setattr(checks, "clock", lambda: now)
    assert storm_compaction.execute_in_process(resources={"lake": lake}).success
    counts = files(table.refresh())
    split = {day for day, count in counts.items() if count > 1}
    assert split == {now.date() - timedelta(days=1), now.date()}


def test_tracks_are_read_over_the_hours_of_their_storms(lake: SqliteLake) -> None:
    table = tracks(lake)
    storms = pl.DataFrame(
        [
            {
                "storm_id": f"storm-{s}",
                "storm_start": T0 + s * HOUR,
                "last_window": T0 + (s + 6) * HOUR,
            }
            for s in (0, 6, 120)
        ]
    )
    found = tracks_of(table, storms, ["storm-6", "storm-120"])
    expected = rows(table).filter(pl.col("storm_id").is_in(["storm-6", "storm-120"]))
    assert found.sort("window_start", "storm_id").equals(expected) and found.height == 4
