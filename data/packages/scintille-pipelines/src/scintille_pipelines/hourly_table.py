"""Gold tables of figures per UTC hour that only count again the hours silver changed."""

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta

import polars as pl
from dagster import AssetCheckResult, AssetCheckSeverity, AssetCheckSpec, MaterializeResult
from pyiceberg.catalog import Catalog
from pyiceberg.table import Table
from scintille_lake.maintenance import MaintenancePolicy
from scintille_lake.migrate import sync_table
from scintille_lake.tables import FLASHES, TableDef

from .active_lake import read_files
from .region_hourly import (
    FIELDS,
    Progress,
    floor_day,
    live_files,
    next_month,
    plan,
    ranges,
    read_progress,
)
from .storms import _between, _scan

# Hours counted together: the first run reads three weeks of flashes, too many to hold at once.
AT_ONCE = 48
VERSION = "scintille.version"


def day_of(t: datetime) -> tuple[datetime, datetime]:
    start = floor_day(t)
    return start, start + timedelta(days=1)


def month_of(t: datetime) -> tuple[datetime, datetime]:
    start = floor_day(t).replace(day=1)
    return start, next_month(start)


@dataclass(frozen=True)
class HourlyTable:
    table: TableDef
    key: tuple[str, ...]
    schema: pl.Schema
    partition: Callable[[datetime], tuple[datetime, datetime]]
    count: Callable[[pl.DataFrame, Sequence[datetime]], pl.DataFrame]
    """Rows of one silver file for these hours."""
    merge: Callable[[pl.DataFrame], pl.DataFrame]
    """One row per key from the rows of every file."""
    check: AssetCheckSpec
    failing: Callable[[pl.DataFrame], dict[str, int]]
    """Rows that break the check, per reason."""
    version: str = ""
    """Counts every hour silver has again when it changes."""
    kept: timedelta | None = None
    """How long rows stay, for good without it."""

    def merged(self, parts: Sequence[pl.DataFrame]) -> pl.DataFrame:
        rows = self.merge(pl.concat([pl.DataFrame(schema=self.schema), *parts]))
        return rows.select(pl.col(c).cast(t) for c, t in self.schema.items()).sort(self.key)

    def _counted(self, silver: Table, hours: Sequence[datetime]) -> tuple[list[pl.DataFrame], int]:
        row_filter = " OR ".join(f"({_between('event_time', *r)})" for r in ranges(hours))
        files = live_files(silver, hours)
        parts = read_files(silver, files, FIELDS, row_filter, lambda df: self.count(df, hours))
        return [part for _, part in parts], len(files)

    def _replace(
        self, table: Table, hours: Sequence[datetime], rows: pl.DataFrame, progress: Progress
    ) -> None:
        """Rewrites the partitions of these hours in one snapshot, and drops those too old."""
        parts = " OR ".join(
            f"({_between('hour', *part)})" for part in sorted({self.partition(h) for h in hours})
        )
        old = _scan(table, parts).select(pl.col(c).cast(t) for c, t in self.schema.items())
        kept = old.filter(~pl.col("hour").is_in(list(hours)))
        if self.kept is not None:
            oldest = floor_day(progress.until) - self.kept
            parts += f" OR hour < '{oldest.isoformat()}'"
        table.overwrite(
            pl.concat([kept, rows]).sort(self.key).to_arrow().cast(table.schema().as_arrow()),
            overwrite_filter=parts,
            snapshot_properties=progress.properties() | {VERSION: self.version},
        )

    def _outdated(self, table: Table) -> bool:
        snapshot = table.current_snapshot()
        values = snapshot.summary.additional_properties if snapshot and snapshot.summary else {}
        return values.get(VERSION, "") != self.version

    def _checked(self, rows: pl.DataFrame) -> AssetCheckResult:
        failing = {
            "duplicates": rows.height - rows.select(self.key).n_unique(),
            **self.failing(rows),
        }
        return AssetCheckResult(
            check_name=self.check.name,
            passed=not any(failing.values()),
            severity=AssetCheckSeverity.ERROR,
            metadata=failing,
        )

    def update(self, catalog: Catalog, now: datetime, rebuild: bool = False) -> MaterializeResult:  # type: ignore[type-arg]
        sync_table(catalog, self.table)
        table = catalog.load_table(self.table.identifier)
        silver = catalog.load_table(FLASHES.identifier)
        retention_days = MaintenancePolicy.from_env().silver_retention_days
        again = rebuild or self._outdated(table)
        planned = plan(silver, read_progress(table), now, retention_days, again)
        if planned is None or not planned.hours:
            empty = self._checked(pl.DataFrame(schema=self.schema))
            return MaterializeResult(metadata={"hours": 0}, check_results=[empty])
        hours = planned.hours
        parts: list[pl.DataFrame] = []
        files = 0
        for i in range(0, len(hours), AT_ONCE):
            found, read = self._counted(silver, hours[i : i + AT_ONCE])
            parts += found
            files += read
        rows = self.merged(parts)
        check = self._checked(rows)
        if check.passed:
            self._replace(table, hours, rows, planned.progress)
        return MaterializeResult(
            metadata={
                "hours": len(hours),
                "first_hour": hours[0].isoformat(),
                "until": planned.progress.until.isoformat(),
                "silver_files": files,
                "rows": rows.height,
            },
            check_results=[check],
        )
