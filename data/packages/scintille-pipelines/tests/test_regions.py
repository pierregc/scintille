"""Lightning figures per country: `gold/region_hourly` and the `regions/` feed."""

import json
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import polars as pl
import pyarrow as pa
import pytest
from dagster import AssetsDefinition, ExecuteInProcessResult, RunConfig, materialize
from obstore.store import MemoryStore, ObjectStore
from pyiceberg.catalog import Catalog
from pyiceberg.catalog.sql import SqlCatalog
from pyiceberg.io import FileIO
from pyiceberg.manifest import ManifestEntry, ManifestFile
from pyiceberg.table import snapshots
from scintille_contract.countries import (
    REGION_DETAIL_MAX_BYTES,
    REGION_INDEX_MAX_BYTES,
    country_list,
)
from scintille_contract.models import (
    SCHEMA_VERSION,
    RegionDetail,
    RegionIndex,
    RegionStorm,
    StormSummary,
)
from scintille_ingest.ownership import flag_outside_owner
from scintille_lake.migrate import migrate, sync_table
from scintille_lake.tables import FLASHES
from scintille_pipelines import region_feed, region_hourly
from scintille_pipelines.geocoding import Borders
from scintille_pipelines.geodata.country_list import listed
from scintille_pipelines.gold.models import SOURCE_SLA_DAILY
from scintille_pipelines.region_feed import (
    INDEX_PATH,
    STATE_PATH,
    RegionsConfig,
    needed,
    region_index_feed,
    regions_feed,
)
from scintille_pipelines.region_hourly import REGION_HOURLY, RegionHourlyConfig, read_progress
from scintille_pipelines.resources import FeedResource, LakeResource
from scintille_pipelines.storm_catalog import LATEST_INDEX_PATH, ObjectCatalogStore, index_pages
from scintille_pipelines.storms import STORMS, _between

HOUR = timedelta(hours=1)
MINUTE = timedelta(minutes=1)
DAY = timedelta(days=1)
D0 = datetime(2026, 7, 15, tzinfo=UTC)
NOW = D0 + 14 * HOUR + 30 * MINUTE
CAYENNE, PARIS, LAGOS, OCEAN = (4.92, -52.31), (48.85, 2.35), (6.6, 3.4), (30.0, -40.0)

type Flash = tuple[str, datetime, tuple[float, float]]


class SqliteLake(LakeResource):
    path: str

    def catalog(self) -> Catalog:
        return SqlCatalog(
            "test", uri=f"sqlite:///{self.path}/catalog.db", warehouse=f"file://{self.path}"
        )


BUCKET: list[ObjectStore] = []
WRITES: list[str] = []


class MemoryFeed(FeedResource):
    def store(self) -> ObjectStore:
        return BUCKET[0]


class CountedStore(ObjectCatalogStore):
    def put(self, path: str, data: bytes, headers: dict[str, str]) -> None:
        WRITES.append(path)
        super().put(path, data, headers)


class Pipeline:
    """The three assets over a SQLite lake and an in-memory bucket, at a chosen time."""

    def __init__(self, path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        self.lake = SqliteLake(path=str(path))
        self.monkeypatch = monkeypatch
        self.ids = 0
        migrate(self.lake.catalog())
        BUCKET[:] = [MemoryStore()]
        monkeypatch.setattr(region_feed, "ObjectCatalogStore", CountedStore)

    def add(self, *flashes: Flash) -> None:
        rows = [
            {
                "flash_id": f"{self.ids + i:032x}",
                "source": source,
                "product_file": "test.nc",
                "native_flash_id": i,
                "event_time": when,
                "ingest_time": when,
                "lat": lat,
                "lon": lon,
                "energy_raw": 2.0,
                "energy_unit": "J",
                "intensity": 0.5,
                "area_km2": 100.0,
                "duration_ms": 200.0,
                "quality": [],
                "parser_version": "test",
                "calibration_version": "test",
            }
            for i, (source, when, (lat, lon)) in enumerate(flashes)
        ]
        self.ids += len(rows)
        table = self.lake.catalog().load_table(FLASHES.identifier)
        flagged = flag_outside_owner(
            pl.DataFrame(rows, schema_overrides={"quality": pl.List(pl.String)})
        )
        table.append(flagged.to_arrow().cast(table.schema().as_arrow()))

    def run(
        self, now: datetime, *assets: AssetsDefinition, **config: object
    ) -> ExecuteInProcessResult:
        self.monkeypatch.setattr(region_hourly, "utc_now", lambda: now)
        self.monkeypatch.setattr(region_feed, "utc_now", lambda: now)
        WRITES.clear()
        result = materialize(
            list(assets),
            resources={"lake": self.lake, "feed_bucket": MemoryFeed()},
            run_config=RunConfig(config) if config else None,
        )
        assert result.success
        return result

    def hourly(self, now: datetime, rebuild: bool = False) -> dict[str, object]:
        config = {"gold__region_hourly": RegionHourlyConfig(rebuild=rebuild)}
        result = self.run(now, region_hourly.region_hourly, region_index_feed, **config)
        event = result.asset_materializations_for_node("gold__region_hourly")[0]
        return {key: value.value for key, value in event.metadata.items()}

    def files(self, now: datetime, rebuild: bool = False) -> None:
        self.run(now, regions_feed, **{"feeds__regions": RegionsConfig(rebuild=rebuild)})

    def counts(self) -> set[tuple[datetime, str, str, int]]:
        table = self.lake.catalog().load_table(REGION_HOURLY.identifier)
        return {tuple(row.values()) for row in table.scan().to_arrow().to_pylist()}

    def read(self, path: str) -> bytes:
        body = ObjectCatalogStore(BUCKET[0]).get(path)
        assert body is not None
        return body

    def index(self) -> RegionIndex:
        return RegionIndex.model_validate_json(self.read(INDEX_PATH))

    def detail(self, code: str) -> RegionDetail:
        return RegionDetail.model_validate_json(self.read(f"regions/{code}.json"))

    def region(self, code: str) -> tuple[int, int, int]:
        r = next(r for r in self.index().regions if r.code == code)
        return r.last_hour, r.last_24_hours, r.today


@pytest.fixture
def pipeline(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Pipeline:
    return Pipeline(tmp_path, monkeypatch)


def test_borders_follow_iso_codes() -> None:
    places = {
        "GF": CAYENNE,
        "FR": PARIS,
        "NG": LAGOS,
        "YT": (-12.8, 45.15),
        "RE": (-21.1, 55.5),
        "SO": (9.56, 44.06),
        "CY": (35.3, 33.3),
        "FJ": (-17.8, 178.0),
        None: OCEAN,
    }
    lat, lon = np.array(list(places.values())).T
    assert Borders.load().locate(lat, lon).tolist() == list(places)
    assert Borders.load().locate(np.array([]), np.array([])).tolist() == []


def test_country_list_matches_the_borders() -> None:
    borders = Borders.load()
    covered = listed(dict(zip(borders.codes, borders.shapes, strict=True)))
    assert covered == {c.code: c.coverage for c in country_list().countries}


def test_a_flash_over_cayenne_counts_for_french_guiana(pipeline: Pipeline) -> None:
    pipeline.add(("glm-east", NOW - HOUR, CAYENNE), ("mtg-li", NOW - HOUR, PARIS))
    pipeline.hourly(NOW)
    assert pipeline.counts() == {
        (D0 + 13 * HOUR, "GF", "glm-east", 1),
        (D0 + 13 * HOUR, "FR", "mtg-li", 1),
    }
    assert pipeline.region("GF") == pipeline.region("FR") == (1, 1, 1)


def test_a_flash_seen_by_two_satellites_counts_once(pipeline: Pipeline) -> None:
    pipeline.add(("glm-east", NOW - HOUR, CAYENNE), ("mtg-li", NOW - HOUR, CAYENNE))
    pipeline.hourly(NOW)
    assert pipeline.counts() == {(D0 + 13 * HOUR, "GF", "glm-east", 1)}


def test_index_has_every_country_and_its_windows(pipeline: Pipeline) -> None:
    pipeline.add(
        ("mtg-li", D0 - 10 * HOUR - MINUTE, LAGOS),  # 25 h before 14:00
        ("mtg-li", D0 - 10 * HOUR, LAGOS),
        ("mtg-li", D0 - MINUTE, LAGOS),
        ("mtg-li", D0, LAGOS),
        ("mtg-li", D0 + 13 * HOUR, LAGOS),
        ("mtg-li", D0 + 14 * HOUR - timedelta(milliseconds=1), LAGOS),
        ("mtg-li", D0 + 14 * HOUR, LAGOS),
        ("glm-east", D0 + 14 * HOUR + 20 * MINUTE, OCEAN),
    )
    pipeline.hourly(NOW)
    index = pipeline.index()
    assert index.published_at == NOW and index.until == D0 + 14 * HOUR and index.day == "2026-07-15"
    assert pipeline.region("NG") == (2, 5, 3)
    assert [r.code for r in index.regions] == [c.code for c in country_list().countries]
    assert pipeline.region("FR") == (0, 0, 0)
    assert {s.source: s.last_observation_time for s in index.sources} == {
        "glm-east": D0 + 14 * HOUR + 20 * MINUTE,
        "glm-west": None,
        "mtg-li": D0 + 14 * HOUR,
    }


def test_the_day_before_stays_today_until_the_first_hour_ends(pipeline: Pipeline) -> None:
    pipeline.add(("mtg-li", D0 + 5 * HOUR, LAGOS), ("mtg-li", D0 + 23 * HOUR, LAGOS))
    pipeline.hourly(D0 + DAY + 30 * MINUTE)
    assert pipeline.index().day == "2026-07-15" and pipeline.region("NG") == (1, 2, 2)
    pipeline.hourly(D0 + DAY + HOUR + 30 * MINUTE)
    assert pipeline.index().day == "2026-07-16" and pipeline.region("NG") == (0, 2, 0)


def test_only_new_and_late_hours_are_counted_again(pipeline: Pipeline) -> None:
    pipeline.add(("mtg-li", D0 - 3 * DAY, LAGOS), ("mtg-li", NOW - HOUR, LAGOS))
    first = pipeline.hourly(NOW)
    assert first["first_hour"] == (D0 - 3 * DAY).isoformat() and first["hours"] == 3 * 24 + 14
    pipeline.add(("mtg-li", NOW + 10 * MINUTE, LAGOS))
    pipeline.add(("mtg-li", D0 - 2 * DAY + 5 * HOUR, LAGOS))
    second = pipeline.hourly(NOW + HOUR)
    assert second["hours"] == 2 and second["silver_files"] == 2
    assert second["first_hour"] == (D0 - 2 * DAY + 5 * HOUR).isoformat()
    assert {(hour, n) for hour, _, _, n in pipeline.counts()} == {
        (D0 - 3 * DAY, 1),
        (D0 - 2 * DAY + 5 * HOUR, 1),
        (D0 + 13 * HOUR, 1),
        (D0 + 14 * HOUR, 1),
    }
    table = pipeline.lake.catalog().load_table(REGION_HOURLY.identifier)
    assert len(list(table.scan().plan_files())) == 1


def test_older_manifests_are_left_unread(
    pipeline: Pipeline, monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = [D0]
    monkeypatch.setattr(snapshots, "time", SimpleNamespace(time=lambda: clock[0].timestamp()))
    for i in range(24):
        pipeline.add(("mtg-li", D0 + i * 30 * MINUTE, LAGOS))
        clock[0] = D0 + (i + 1) * 30 * MINUTE + 10 * MINUTE
    read = []
    fetch = ManifestFile.fetch_manifest_entry

    def counted(
        self: ManifestFile, io: FileIO, discard_deleted: bool = True
    ) -> list[ManifestEntry]:
        read.append(self.manifest_path)
        return fetch(self, io, discard_deleted)

    monkeypatch.setattr(ManifestFile, "fetch_manifest_entry", counted)
    silver = pipeline.lake.catalog().load_table(FLASHES.identifier)
    for hours in ([D0 + 10 * HOUR], [D0 + 4 * HOUR, D0 + 11 * HOUR], [D0]):
        read.clear()
        files = {f.file_path for f in region_hourly.live_files(silver, hours)}
        assert len(read) <= 2 * (12 - hours[0].hour) + 1
        both = " OR ".join(f"({_between('event_time', h, h + HOUR)})" for h in hours)
        assert files == {t.file.file_path for t in silver.scan(row_filter=both).plan_files()}


def test_nothing_new_writes_only_the_index(pipeline: Pipeline) -> None:
    pipeline.add(("mtg-li", D0 - DAY, LAGOS), ("mtg-li", NOW - HOUR, LAGOS))
    pipeline.hourly(NOW)
    pipeline.files(NOW)
    assert len(WRITES) == len(country_list().countries) + 1
    bodies = {code: pipeline.read(f"regions/{code}.json") for code in ("NG", "FR")}
    index, table = pipeline.index(), pipeline.lake.catalog().load_table(REGION_HOURLY.identifier)
    later = NOW + 5 * MINUTE
    assert pipeline.hourly(later)["hours"] == 0
    assert WRITES == [INDEX_PATH]
    assert pipeline.index() == index.model_copy(update={"published_at": later})
    again = pipeline.lake.catalog().load_table(REGION_HOURLY.identifier)
    assert again.current_snapshot() == table.current_snapshot()
    pipeline.files(later)
    assert WRITES == []
    assert bodies == {code: pipeline.read(f"regions/{code}.json") for code in bodies}


def test_counting_everything_again_gives_the_same_rows(pipeline: Pipeline) -> None:
    pipeline.add(*(("mtg-li", D0 + i * 7 * MINUTE, LAGOS) for i in range(100)))
    pipeline.hourly(NOW)
    before = pipeline.counts()
    assert sum(n for *_, n in before) == 100
    assert pipeline.hourly(NOW, rebuild=True)["hours"] == 14
    assert pipeline.counts() == before


def test_counts_outlive_silver(pipeline: Pipeline, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCINTILLE_SILVER_RETENTION_DAYS", "7")
    pipeline.add(("mtg-li", D0 - 6 * DAY, LAGOS), ("mtg-li", D0 + HOUR, LAGOS))
    pipeline.hourly(NOW)
    silver = pipeline.lake.catalog().load_table(FLASHES.identifier)
    silver.delete(f"event_time < '{(D0 - 5 * DAY).isoformat()}'")
    pipeline.add(("mtg-li", D0 + DAY, LAGOS))
    pipeline.hourly(NOW + DAY)
    assert pipeline.hourly(NOW + DAY, rebuild=True)["hours"] == 24 + 14
    assert len(pipeline.counts()) == 3
    progress = read_progress(pipeline.lake.catalog().load_table(REGION_HOURLY.identifier))
    assert progress is not None and progress.since == D0 - 6 * DAY


def test_a_broken_history_counts_every_hour_again(pipeline: Pipeline) -> None:
    pipeline.add(("mtg-li", NOW - HOUR, LAGOS))
    pipeline.hourly(NOW)
    silver = pipeline.lake.catalog().load_table(FLASHES.identifier)
    assert region_hourly.added_since(silver, 42) is None
    assert region_hourly.added_since(silver, silver.current_snapshot().snapshot_id) == []  # type: ignore[union-attr]


def sla(pipeline: Pipeline, day: date, **values: float) -> None:
    catalog = pipeline.lake.catalog()
    sync_table(catalog, SOURCE_SLA_DAILY.table)
    table = catalog.load_table(SOURCE_SLA_DAILY.table.identifier)
    rows = [
        {
            "day": day,
            "source": source.replace("_", "-"),
            "files": 100,
            "expected_files": 100,
            "completeness": value,
            "failed_files": 0,
            "latency_p50_s": 1.0,
            "latency_p95_s": 1.0,
        }
        for source, value in values.items()
    ]
    table.append(pa.Table.from_pylist(rows, schema=table.schema().as_arrow()))


def test_files_have_closed_days_and_their_completeness(pipeline: Pipeline) -> None:
    pipeline.add(
        ("mtg-li", D0 - 2 * DAY, LAGOS),
        ("mtg-li", D0 - 2 * DAY, OCEAN),
        ("mtg-li", D0 - MINUTE, LAGOS),
        ("mtg-li", D0 + MINUTE, LAGOS),
    )
    sla(pipeline, (D0 - 2 * DAY).date(), glm_east=1.0, glm_west=0.5, mtg_li=0.25)
    pipeline.hourly(NOW)
    pipeline.files(NOW)
    nigeria = pipeline.detail("NG")
    assert nigeria.first_day == "2026-07-13"
    assert [(d.day, d.flashes, d.completeness) for d in nigeria.days] == [
        ("2026-07-13", 1, 0.25),
        ("2026-07-14", 1, None),
    ]
    france = pipeline.detail("FR")
    assert [d.flashes for d in france.days] == [0, 0] and france.published_at == NOW
    # Two satellites share Mexico: GLM East counts 72 % of it.
    mexico = pipeline.detail("MX").days[0].completeness
    assert mexico is not None and 0.85 < mexico < 0.87
    sla(pipeline, (D0 - DAY).date(), glm_east=1.0, glm_west=1.0, mtg_li=1.0)
    pipeline.files(NOW + 3 * HOUR)
    assert pipeline.detail("NG").days[1].completeness == 1.0


def test_older_completeness_comes_from_the_state(pipeline: Pipeline) -> None:
    pipeline.add(("mtg-li", D0 - 5 * DAY, LAGOS))
    for i in range(1, 6):
        sla(pipeline, (D0 - i * DAY).date(), glm_east=1.0, glm_west=1.0, mtg_li=i / 10)
    pipeline.hourly(NOW)
    pipeline.files(NOW)
    expected: list[float | None] = [0.5, 0.4, 0.3, 0.2, 0.1]
    assert [d.completeness for d in pipeline.detail("NG").days] == expected
    table = pipeline.lake.catalog().load_table(SOURCE_SLA_DAILY.table.identifier)
    table.delete()
    for i in (1, 4):
        sla(pipeline, (D0 - i * DAY).date(), glm_east=1.0, glm_west=1.0, mtg_li=0.9)
    pipeline.files(NOW + HOUR)
    expected = [0.5, 0.4, 0.3, None, 0.9]
    assert [d.completeness for d in pipeline.detail("NG").days] == expected
    pipeline.files(NOW + HOUR, rebuild=True)
    expected = [None, 0.9, None, None, 0.9]
    assert [d.completeness for d in pipeline.detail("NG").days] == expected


def test_history_stops_at_thirty_days(pipeline: Pipeline, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCINTILLE_SILVER_RETENTION_DAYS", "40")
    pipeline.add(("mtg-li", D0 - 35 * DAY, LAGOS), ("mtg-li", D0 - 30 * DAY, LAGOS))
    pipeline.hourly(NOW)
    pipeline.files(NOW)
    nigeria = pipeline.detail("NG")
    assert len(nigeria.days) == 30 and nigeria.days[0].flashes == 1
    assert nigeria.first_day == nigeria.days[0].day == "2026-06-15"


def summary(i: int, start: datetime, flashes: int, closed: bool = True) -> StormSummary:
    return StormSummary(
        storm_id=f"storm-{i}",
        slug=f"storm-{i}",
        name="Cayenne",
        label="Cayenne, France",
        country_code="FR",
        t_start=start,
        t_end=start + HOUR,
        closed=closed,
        flashes=flashes,
        peak_rate=1,
        level=3,
        level_name="Severe",
        level_rule="test",
        sources=["glm-east"],
        distance_km=1.0,
    )


def publish_storms(
    pipeline: Pipeline, storms: list[tuple[StormSummary, tuple[float, float]]], now: datetime
) -> None:
    """The catalog's index pages, and the centres in gold.storms."""
    store = ObjectCatalogStore(BUCKET[0])
    pages = index_pages([s for s, _ in storms], now)
    for page in pages:
        store.put(f"storms/index/{page.page}.json", page.model_dump_json().encode(), {})
    store.put(LATEST_INDEX_PATH, pages[-1].model_dump_json().encode(), {})
    catalog = pipeline.lake.catalog()
    sync_table(catalog, STORMS)
    table = catalog.load_table(STORMS.identifier)
    rows = [
        {
            "storm_id": s.storm_id,
            "storm_start": region_hourly.floor_hour(s.t_start),
            "last_window": region_hourly.floor_hour(s.t_end),
            "t_start": s.t_start,
            "t_end": s.t_end,
            "closed": s.closed,
            "steps": 1,
            "flash_count": s.flashes,
            "max_cell_flashes": s.flashes,
            "max_area_km2": 1.0,
            "lat": lat,
            "lon": lon,
            "west": lon,
            "south": lat,
            "east": lon,
            "north": lat,
            "sources": ["glm-east"],
            "split_from": None,
            "track": [],
            "params": "test",
        }
        for s, (lat, lon) in storms
    ]
    table.overwrite(pa.Table.from_pylist(rows, schema=table.schema().as_arrow()))


def test_storms_go_to_the_country_under_their_centre(pipeline: Pipeline) -> None:
    pipeline.add(("glm-east", D0 - DAY, CAYENNE))
    pipeline.hourly(NOW)
    old = [(summary(i, D0 - 70 * DAY + i * HOUR, 9999), CAYENNE) for i in range(60)]
    recent = [(summary(100 + i, D0 - 20 * DAY + i * HOUR, 200 - i), CAYENNE) for i in range(120)]
    ongoing = (summary(500, D0 + 9 * HOUR, 5000, closed=False), CAYENNE)
    elsewhere = [(summary(501, D0, 50), PARIS), (summary(502, D0, 60), OCEAN)]
    publish_storms(pipeline, [*old, *recent, ongoing, *elsewhere], NOW)
    pipeline.files(NOW)
    guiana = pipeline.detail("GF")
    assert [s.slug for s in guiana.latest_storms] == [f"storm-{i}" for i in range(219, 214, -1)]
    assert [s.slug for s in guiana.biggest_storms] == [f"storm-{i}" for i in range(100, 105)]
    assert [s.slug for s in pipeline.detail("FR").latest_storms] == ["storm-501"]
    assert pipeline.detail("NG").latest_storms == []

    state = json.loads(pipeline.read(STATE_PATH))
    assert datetime.fromisoformat(state["since"]) == D0 + 9 * HOUR
    pipeline.files(NOW)
    assert WRITES == []

    over = (summary(500, D0 + 9 * HOUR, 7000), CAYENNE)
    publish_storms(pipeline, [*old, *recent, over, *elsewhere], NOW)
    pipeline.hourly(NOW + 3 * HOUR)
    pipeline.files(NOW + 3 * HOUR)
    assert WRITES == ["regions/GF.json", STATE_PATH] or WRITES == ["regions/GF.json"]
    guiana = pipeline.detail("GF")
    assert guiana.latest_storms[0].slug == guiana.biggest_storms[0].slug == "storm-500"
    before = {code: pipeline.detail(code) for code in ("GF", "FR")}
    pipeline.files(NOW + 3 * HOUR, rebuild=True)
    assert before == {code: pipeline.detail(code) for code in before}


def test_storms_kept_are_the_ones_a_later_file_may_need() -> None:
    rng = np.random.default_rng(7)
    detail = [
        summary(i, D0 + int(h) * HOUR, int(n))
        for i, (h, n) in enumerate(
            zip(rng.permutation(500), rng.integers(1, 200, 500), strict=True)
        )
    ]
    storms = [RegionStorm(**s.model_dump(include=set(RegionStorm.model_fields))) for s in detail]
    kept = needed(storms, D0)
    assert len(kept) < 60
    for hours in (0, 100, 300, 450, 499):
        since = D0 + hours * HOUR
        window = [s for s in storms if s.t_start >= since]
        left = [s for s in kept if s.t_start >= since]
        top = sorted((s.flashes for s in window), reverse=True)[:5]
        assert sorted((s.flashes for s in left), reverse=True)[:5] == top
        latest = sorted(window, key=lambda s: s.t_start, reverse=True)[:5]
        assert left[:5] == latest


def test_a_file_over_its_limit_stops_the_run_before_any_write(
    pipeline: Pipeline, monkeypatch: pytest.MonkeyPatch
) -> None:
    pipeline.add(("mtg-li", D0 - DAY, LAGOS))
    pipeline.hourly(NOW)
    monkeypatch.setattr(region_feed, "REGION_DETAIL_MAX_BYTES", 100)
    WRITES.clear()
    with pytest.raises(ValueError, match="over its limit"):
        pipeline.files(NOW)
    assert WRITES == []


def test_files_stay_under_their_limits_at_their_fullest() -> None:
    text = {"name": "é" * 60, "label": "é" * 160, "level_name": "x" * 20, "slug": "a" * 80}
    storm = RegionStorm(**text, t_start=NOW, t_end=NOW, flashes=9_999_999, level=5)
    day = {"day": "2026-07-15", "flashes": 99_999_999, "completeness": 0.123}
    detail = RegionDetail(
        schema_version=SCHEMA_VERSION,
        published_at=NOW,
        code="FR",
        first_day="2026-07-15",
        days=[day] * 30,  # type: ignore[list-item]
        latest_storms=[storm] * 5,
        biggest_storms=[storm] * 5,
    )
    assert len(detail.model_dump_json().encode()) < REGION_DETAIL_MAX_BYTES
    assert len(country_list().countries) * 90 < REGION_INDEX_MAX_BYTES


def test_nothing_is_published_without_flashes(pipeline: Pipeline) -> None:
    pipeline.hourly(NOW)
    pipeline.files(NOW)
    assert WRITES == []
