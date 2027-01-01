"""Lightning figures per country: `gold/region_hourly` and the `regions/` feed."""

import json
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import polars as pl
import pyarrow as pa
import pytest
from dagster import AssetsDefinition, ExecuteInProcessResult, RunConfig, materialize
from obstore.store import MemoryStore, ObjectStore
from PIL import Image
from pyiceberg.catalog import Catalog
from pyiceberg.catalog.sql import SqlCatalog
from pyiceberg.io import FileIO
from pyiceberg.manifest import ManifestEntry, ManifestFile
from pyiceberg.table import snapshots
from scintille_contract.cities import CITY_DETAIL_MAX_BYTES, city_list
from scintille_contract.countries import (
    REGION_DETAIL_MAX_BYTES,
    REGION_INDEX_MAX_BYTES,
    REGION_NIGHTS_MAX_BYTES,
    country_list,
)
from scintille_contract.models import (
    SCHEMA_VERSION,
    CityDay,
    CityDetail,
    CityList,
    CityPeak,
    CityPeriod,
    CityPicture,
    CityStorm,
    NightCity,
    RegionDetail,
    RegionIndex,
    RegionNight,
    RegionNights,
    RegionStorm,
    StormSummary,
)
from scintille_ingest.ownership import flag_outside_owner
from scintille_lake.migrate import migrate, sync_table
from scintille_lake.tables import FLASHES
from scintille_pipelines import (
    city_feed,
    city_flashes,
    city_hourly,
    region_feed,
    region_hourly,
    source_hourly,
    storm_passages,
)
from scintille_pipelines.city_feed import cities_feed
from scintille_pipelines.clustering import KM_PER_DEGREE
from scintille_pipelines.geocoding import Borders
from scintille_pipelines.geodata.country_list import listed
from scintille_pipelines.gold.models import SOURCE_SLA_DAILY
from scintille_pipelines.region_feed import (
    INDEX_PATH,
    NIGHTS_PATH,
    STATE_PATH,
    RegionsConfig,
    needed,
    region_index_feed,
    region_nights_feed,
    regions_feed,
)
from scintille_pipelines.region_hourly import REGION_HOURLY, RegionHourlyConfig, read_progress
from scintille_pipelines.resources import FeedResource, LakeResource
from scintille_pipelines.storm_catalog import (
    LATEST_INDEX_PATH,
    PUBLISHED_PATH,
    ObjectCatalogStore,
    index_pages,
)
from scintille_pipelines.storm_levels import STORM_LEVELS
from scintille_pipelines.storm_names import STORM_NAMES
from scintille_pipelines.storms import STORM_TRACKS, STORMS, _between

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
        for module in (region_feed, city_feed):
            monkeypatch.setattr(module, "ObjectCatalogStore", CountedStore)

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
        modules = (region_hourly, city_hourly, source_hourly, region_feed, city_flashes, city_feed)
        for module in modules:
            self.monkeypatch.setattr(module, "utc_now", lambda: now)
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

    def nights(self, now: datetime) -> dict[str, RegionNight]:
        self.run(
            now,
            region_hourly.region_hourly,
            city_hourly.city_hourly,
            source_hourly.source_hourly,
            region_nights_feed,
        )
        nights = RegionNights.model_validate_json(self.read(NIGHTS_PATH))
        assert nights.published_at == now
        return {n.code: n for n in nights.nights}

    def cities(self) -> pl.DataFrame:
        table = self.lake.catalog().load_table(city_hourly.CITY_HOURLY.table.identifier)
        rows = pl.from_arrow(table.scan().to_arrow())
        assert isinstance(rows, pl.DataFrame)
        return rows.sort("hour", "city_id")

    def passages(self) -> pl.DataFrame:
        table = self.lake.catalog().load_table(storm_passages.STORM_PASSAGES.identifier)
        rows = pl.from_arrow(table.scan().to_arrow())
        assert isinstance(rows, pl.DataFrame)
        return rows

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


def test_days_close_at_local_midnight(pipeline: Pipeline) -> None:
    pipeline.add(
        ("mtg-li", D0 - 3 * DAY, OCEAN),
        # Nigeria is one hour ahead of UTC, French Guiana three hours behind.
        *(("mtg-li", D0 - DAY + h * HOUR, LAGOS) for h in (-2, -1, 0, 22, 23)),
        *(("glm-east", D0 - DAY + h * HOUR, CAYENNE) for h in (2, 3, 26, 27)),
    )
    pipeline.hourly(D0 + 2 * HOUR + 30 * MINUTE)
    pipeline.files(D0 + 2 * HOUR + 30 * MINUTE)
    nigeria, guiana = pipeline.detail("NG"), pipeline.detail("GF")
    assert nigeria.utc_offset == 1 and guiana.utc_offset == -3
    assert [(d.day, d.flashes) for d in nigeria.days] == [("2026-07-13", 1), ("2026-07-14", 3)]
    assert [(d.day, d.flashes) for d in guiana.days] == [("2026-07-12", 0), ("2026-07-13", 1)]
    assert nigeria.first_day == "2026-07-13" and guiana.first_day == "2026-07-12"
    pipeline.hourly(D0 + 3 * HOUR + 30 * MINUTE)
    pipeline.files(D0 + 3 * HOUR + 30 * MINUTE)
    assert pipeline.detail("NG") == nigeria
    assert pipeline.detail("GF").days[-1].flashes == 2


def test_a_local_day_takes_the_completeness_of_its_utc_days(pipeline: Pipeline) -> None:
    pipeline.add(("mtg-li", D0 - 4 * DAY, LAGOS), ("mtg-li", D0 - MINUTE, LAGOS))
    sla(pipeline, (D0 - 3 * DAY).date(), glm_east=1.0, glm_west=1.0, mtg_li=1.0)
    sla(pipeline, (D0 - 2 * DAY).date(), glm_east=1.0, glm_west=0.5, mtg_li=0.25)
    pipeline.hourly(NOW)
    pipeline.files(NOW)
    assert [(d.day, d.completeness) for d in pipeline.detail("NG").days] == [
        ("2026-07-12", 1.0),
        ("2026-07-13", 0.281),
        ("2026-07-14", None),
    ]
    # Two satellites share Mexico: GLM East counts 72 % of it. Its day starts at 06:00 UTC.
    assert [d.day for d in pipeline.detail("MX").days] == [
        "2026-07-11",
        "2026-07-12",
        "2026-07-13",
        "2026-07-14",
    ]
    mexico = pipeline.detail("MX").days[2].completeness
    assert mexico is not None and 0.85 < mexico < 0.87
    sla(pipeline, (D0 - DAY).date(), glm_east=1.0, glm_west=1.0, mtg_li=1.0)
    pipeline.files(NOW + 3 * HOUR)
    assert pipeline.detail("NG").days[2].completeness == 0.969


def test_older_completeness_comes_from_the_state(pipeline: Pipeline) -> None:
    # Ghana lives on UTC.
    pipeline.add(("mtg-li", D0 - 5 * DAY, LAGOS))
    for i in range(1, 6):
        sla(pipeline, (D0 - i * DAY).date(), glm_east=1.0, glm_west=1.0, mtg_li=i / 10)
    pipeline.hourly(NOW)
    pipeline.files(NOW)
    expected: list[float | None] = [0.5, 0.4, 0.3, 0.2, 0.1]
    assert [d.completeness for d in pipeline.detail("GH").days] == expected
    table = pipeline.lake.catalog().load_table(SOURCE_SLA_DAILY.table.identifier)
    table.delete()
    for i in (1, 4):
        sla(pipeline, (D0 - i * DAY).date(), glm_east=1.0, glm_west=1.0, mtg_li=0.9)
    pipeline.files(NOW + HOUR)
    expected = [0.5, 0.4, 0.3, None, 0.9]
    assert [d.completeness for d in pipeline.detail("GH").days] == expected
    pipeline.files(NOW + HOUR, rebuild=True)
    expected = [None, 0.9, None, None, 0.9]
    assert [d.completeness for d in pipeline.detail("GH").days] == expected


def test_history_stops_at_thirty_days(pipeline: Pipeline, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCINTILLE_SILVER_RETENTION_DAYS", "40")
    pipeline.add(("mtg-li", D0 - 35 * DAY, LAGOS), ("mtg-li", D0 - 30 * DAY, LAGOS))
    pipeline.hourly(NOW)
    pipeline.files(NOW)
    nigeria = pipeline.detail("NG")
    assert len(nigeria.days) == 30 and nigeria.days[0].flashes == 1
    assert nigeria.first_day == nigeria.days[0].day == "2026-06-15"


GUAYAQUIL, JOHANNESBURG, KERALA = (-2.2, -79.9), (-26.2, 28.05), (10.0, 76.6)
AUCKLAND = (-36.85, 174.76)


def signs_of_life(start: datetime, hours: int, *down: tuple[str, int]) -> list[Flash]:
    """A flash at sea every ten minutes for each satellite, except in the (source, hour) down."""
    seas = {"glm-east": (30.0, -60.0), "glm-west": (20.0, -140.0), "mtg-li": (0.0, 0.0)}
    return [
        (source, start + h * HOUR + m * MINUTE, sea)
        for source, sea in seas.items()
        for h in range(hours)
        for m in range(0, 60, 10)
        if (source, h) not in down
    ]


def test_the_last_night_follows_each_clock(pipeline: Pipeline) -> None:
    pipeline.add(
        *signs_of_life(D0 - DAY, 40),
        *(("glm-east", D0 + h * HOUR, GUAYAQUIL) for h in (-2, -1, 0, 10, 11)),
        *(("mtg-li", D0 + h * HOUR, JOHANNESBURG) for h in (-9, -8, 3, 4)),
        ("mtg-li", D0 - 11 * HOUR - MINUTE, KERALA),
        ("mtg-li", D0 - 11 * HOUR, KERALA),
        ("glm-west", D0 - 13 * HOUR, AUCKLAND),
    )
    nights = pipeline.nights(NOW)
    ecuador, africa, india = nights["EC"], nights["ZA"], nights["IN"]
    # From 18:00 to 06:00 at UTC-5, UTC+2 and UTC+5:30, where an hour starts at the next one.
    assert (ecuador.start, ecuador.end) == (D0 - HOUR, D0 + 11 * HOUR)
    assert (africa.start, africa.end) == (D0 - 8 * HOUR, D0 + 4 * HOUR)
    assert (india.start, india.end) == (D0 - 11 * HOUR, D0 + HOUR)
    assert [n.utc_offset for n in (ecuador, africa, india)] == [-5, 2, 5]
    assert [n.flashes for n in (ecuador, africa, india)] == [3, 2, 1]
    assert ecuador.cities == [NightCity(id=3657509, name="Guayaquil", flashes=3)]
    assert africa.cities[0].name == "Johannesburg" and len(africa.cities) == 1
    assert {n.completeness for n in nights.values()} == {1.0}
    assert "NZ" not in nights and len(nights) == len(country_list().countries) - 1


def test_a_night_is_under_way_from_midnight_on(pipeline: Pipeline) -> None:
    pipeline.add(
        *signs_of_life(D0 - DAY, 40),
        ("glm-east", D0 - 14 * HOUR, GUAYAQUIL),
        ("glm-east", D0 + 2 * HOUR, GUAYAQUIL),
    )
    before = pipeline.nights(D0 + 4 * HOUR + 30 * MINUTE)["EC"]
    assert (before.end, before.flashes) == (D0 - 13 * HOUR, 1)
    after = pipeline.nights(D0 + 5 * HOUR + 30 * MINUTE)["EC"]
    assert (after.start, after.end, after.flashes) == (D0 - HOUR, D0 + 11 * HOUR, 1)
    assert after.completeness == 1.0


def test_a_silent_satellite_shows_in_the_night(pipeline: Pipeline) -> None:
    down = [("glm-east", h) for h in range(24, 30)]
    pipeline.add(*signs_of_life(D0 - DAY, 40, *down))
    nights = pipeline.nights(NOW)
    assert nights["EC"].completeness == 0.5 and nights["ZA"].completeness == 1.0


def test_cities_count_what_falls_around_them(pipeline: Pipeline) -> None:
    lat, lon = GUAYAQUIL
    north = [(lat + km / 111.19, lon) for km in (0, 24, 26, 49, 51)]
    pipeline.add(
        *(("glm-east", D0 + HOUR + i * 14 * MINUTE, at) for i, at in enumerate(north)),
        ("mtg-li", D0 + HOUR, GUAYAQUIL),
    )
    pipeline.nights(D0 + 3 * HOUR)
    row = pipeline.cities().filter(pl.col("city_id") == 3657509).to_dicts()
    assert [(r["near"], r["wide"], r["q1"], r["q2"], r["q3"], r["q4"]) for r in row] == [
        (2, 4, 2, 0, 0, 0)
    ]
    assert row[0]["first_near"] == D0 + HOUR and row[0]["last_near"] == D0 + HOUR + 14 * MINUTE
    before = pipeline.cities()
    pipeline.add(("glm-east", D0 + HOUR + 50 * MINUTE, GUAYAQUIL), ("mtg-li", D0 - DAY, LAGOS))
    pipeline.nights(D0 + 4 * HOUR)
    row = pipeline.cities().filter(pl.col("city_id") == 3657509).to_dicts()
    assert [(r["near"], r["wide"], r["q4"]) for r in row] == [(3, 5, 1)]
    table = pipeline.lake.catalog().load_table(city_hourly.CITY_HOURLY.table.identifier)
    assert len(list(table.scan().plan_files())) == 2
    assert pipeline.cities().height > before.height


def city_details(pipeline: Pipeline, now: datetime) -> dict[str, CityDetail]:
    pipeline.run(
        now,
        city_hourly.city_hourly,
        source_hourly.source_hourly,
        city_flashes.city_flashes,
        storm_passages.storm_passages,
        cities_feed,
    )
    return {
        c.slug: CityDetail.model_validate_json(pipeline.read(f"cities/{c.slug}.json"))
        for c in city_list().cities
    }


def test_a_city_file_tells_its_night_and_its_days(pipeline: Pipeline) -> None:
    lat, lon = GUAYAQUIL
    evening = D0 + 65 * MINUTE  # 20:05 at UTC-5
    pipeline.add(
        *signs_of_life(D0 - 3 * DAY, 86),
        ("glm-east", evening, GUAYAQUIL),
        *(("glm-east", evening + m * MINUTE, GUAYAQUIL) for m in (11, 14, 20, 38, 39)),
        ("glm-east", D0 + 8 * HOUR + 30 * MINUTE, (lat + 0.2, lon)),
        ("glm-east", D0 + 3 * HOUR, (lat + 0.4, lon)),
        ("glm-east", D0 + 3 * HOUR, (lat, lon + 0.5)),
        ("glm-east", D0 + 12 * HOUR, GUAYAQUIL),
        ("glm-east", D0 - 20 * HOUR, GUAYAQUIL),
    )
    detail = city_details(pipeline, NOW)["guayaquil"]
    night = detail.night
    assert (night.start, night.end) == (D0 - HOUR, D0 + 11 * HOUR)
    assert (night.flashes, night.within_50_km, night.completeness) == (7, 8, 1.0)
    assert (night.first, night.last) == (evening, D0 + 8 * HOUR + 30 * MINUTE)
    # 20:15 to 20:45 holds five of them, more than any half hour of the clock.
    assert night.peak == CityPeak(start=D0 + 75 * MINUTE, flashes=5)
    assert night.hours == [0, 0, 6, 0, 0, 0, 0, 0, 0, 1, 0, 0]
    assert detail.night_before.flashes == 1 and detail.night_before.end == D0 - 13 * HOUR
    assert (detail.today.start, detail.today.end) == (D0 + 5 * HOUR, D0 + 29 * HOUR)
    assert (detail.today.flashes, len(detail.today.hours)) == (2, 9)
    assert detail.last_lightning == detail.today
    assert [(d.day, d.flashes) for d in detail.days] == [
        ("2026-07-12", 0),
        ("2026-07-13", 1),
        ("2026-07-14", 6),
    ]
    drawn = detail.map
    assert drawn is not None and (drawn.start, drawn.flashes, drawn.one_in) == (night.start, 9, 1)
    assert drawn.minute == [125, 136, 139, 145, 163, 164, 240, 240, 570]
    here = (drawn.east[0], drawn.north[0])
    away = {(e - here[0], n - here[1]) for e, n in zip(drawn.east, drawn.north, strict=True)}
    assert max(map(abs, here)) < 20 and away == {(0, 0), (0, 222), (0, 444), (556, 0)}


def test_a_city_and_its_country_count_the_same_night(pipeline: Pipeline) -> None:
    pipeline.add(
        *signs_of_life(D0 - DAY, 40),
        *(("mtg-li", D0 + h * HOUR + h * MINUTE, JOHANNESBURG) for h in range(-10, 6)),
    )
    country = pipeline.nights(NOW)["ZA"]
    city = city_details(pipeline, NOW)["johannesburg"]
    assert (city.night.start, city.night.end) == (country.start, country.end)
    assert city.night.flashes == country.cities[0].flashes == country.flashes == 11


def test_a_calm_night_draws_the_last_lightning(pipeline: Pipeline) -> None:
    pipeline.add(
        *signs_of_life(D0 - 5 * DAY, 134),
        *(("glm-east", D0 - 3 * DAY + h * HOUR, GUAYAQUIL) for h in (6, 7)),
    )
    details = city_details(pipeline, NOW)
    calm = details["guayaquil"]
    assert calm.night.flashes == 0 and calm.night.peak is None and calm.night.first is None
    assert calm.last_lightning is not None and calm.last_lightning.start == D0 - 67 * HOUR
    assert calm.map is not None and calm.map.start == calm.last_lightning.start
    assert calm.map.minute == [60, 120]
    assert details["rosario"].last_lightning is None and details["rosario"].map is None


def test_a_silent_satellite_makes_a_city_count_a_minimum(pipeline: Pipeline) -> None:
    down = [("glm-east", h) for h in range(24, 30)]
    pipeline.add(*signs_of_life(D0 - DAY, 40, *down))
    details = city_details(pipeline, NOW)
    assert details["guayaquil"].night.completeness == 0.5
    assert details["durban"].night.completeness == 1.0


def test_a_night_with_lightning_gets_one_picture(
    pipeline: Pipeline, monkeypatch: pytest.MonkeyPatch
) -> None:
    pipeline.add(
        *signs_of_life(D0 - DAY, 48),
        *(("glm-east", D0 + 2 * HOUR + m * MINUTE, GUAYAQUIL) for m in range(4)),
    )
    # 05:00 in Guayaquil: the night is not over.
    assert city_details(pipeline, D0 + 10 * HOUR + 31 * MINUTE)["guayaquil"].picture is None
    drawn = city_details(pipeline, NOW)
    assert drawn["guayaquil"].picture == CityPicture(
        path="cities/guayaquil.png", start=D0 - HOUR, flashes=4
    )
    assert [path for path in WRITES if path.endswith(".png")] == ["cities/guayaquil.png"]
    with Image.open(BytesIO(pipeline.read("cities/guayaquil.png"))) as image:
        assert (image.format, image.size) == ("PNG", (1200, 630))
    assert [slug for slug, detail in drawn.items() if detail.picture] == ["guayaquil"]

    def broken(*_: object) -> bytes:
        raise OSError("no font")

    # An hour later the same night is not drawn again.
    monkeypatch.setattr(city_feed, "night_picture", broken)
    assert city_details(pipeline, NOW + HOUR)["guayaquil"].picture == drawn["guayaquil"].picture
    # Another count is, and the file goes out without its picture when it cannot be drawn.
    pipeline.add(("glm-east", D0 + 9 * HOUR, GUAYAQUIL))
    monkeypatch.setattr(city_feed, "published_picture", lambda *_: None)
    assert city_details(pipeline, NOW + 2 * HOUR)["guayaquil"].picture is None


def test_a_night_with_missing_data_has_no_picture(pipeline: Pipeline) -> None:
    down = [("glm-east", h) for h in range(24, 30)]
    pipeline.add(*signs_of_life(D0 - DAY, 40, *down), ("glm-east", D0 + 7 * HOUR, GUAYAQUIL))
    detail = city_details(pipeline, NOW)["guayaquil"]
    assert (detail.night.flashes, detail.picture) == (1, None)


def test_a_new_city_gets_the_days_silver_still_has(
    pipeline: Pipeline, monkeypatch: pytest.MonkeyPatch
) -> None:
    pipeline.add(*signs_of_life(D0 - DAY, 40), ("glm-east", D0, GUAYAQUIL))
    table = city_flashes.CITY_FLASHES
    fewer = CityList(cities=[c for c in city_list().cities if c.slug != "guayaquil"])
    monkeypatch.setattr(city_flashes, "city_list", lambda: fewer)
    older = replace(table, version="older")
    older.update(pipeline.lake.catalog(), NOW)
    rows = pipeline.lake.catalog().load_table(table.table.identifier)
    assert rows.scan().to_arrow().num_rows == 0
    monkeypatch.undo()
    table.update(pipeline.lake.catalog(), NOW + HOUR)
    assert rows.refresh().scan().to_arrow().num_rows == 1


def test_flashes_to_draw_leave_after_a_month(
    pipeline: Pipeline, monkeypatch: pytest.MonkeyPatch
) -> None:
    pipeline.add(("glm-east", D0, GUAYAQUIL))
    table = city_flashes.CITY_FLASHES
    table.update(pipeline.lake.catalog(), NOW)
    pipeline.add(("glm-east", D0 + 33 * DAY, GUAYAQUIL))
    table.update(pipeline.lake.catalog(), NOW + 33 * DAY)
    rows = pipeline.lake.catalog().load_table(table.table.identifier).scan().to_arrow()
    assert rows["event_time"].to_pylist() == [D0 + 33 * DAY]


def cell(
    storm: str, hour: datetime, at: tuple[float, float], half_km: float = 10, flashes: int = 100
) -> dict[str, object]:
    """One tracked hour of a square storm."""
    lat, lon = at
    dy = half_km / KM_PER_DEGREE
    dx = dy / np.cos(np.radians(lat))
    ring = [(lon + x * dx, lat + y * dy) for x, y in ((-1, -1), (1, -1), (1, 1), (-1, 1), (-1, -1))]
    return {
        "storm_id": storm,
        "storm_start": D0 - 2 * DAY,
        "window_start": hour,
        "window_end": hour + HOUR,
        "cell_id": f"{storm}-{hour:%d%H}",
        "previous_cell_id": None,
        "split_from": None,
        "merged": [],
        "t_start": hour + 5 * MINUTE,
        "t_end": hour + 55 * MINUTE,
        "flash_count": flashes,
        "hour_flash_count": flashes,
        "lat": lat,
        "lon": lon,
        "west": (lon - dx + 180) % 360 - 180,
        "south": lat - dy,
        "east": (lon + dx + 180) % 360 - 180,
        "north": lat + dy,
        "area_km2": 4 * half_km**2,
        "hull": "POLYGON ((" + ", ".join(f"{x} {y}" for x, y in ring) + "))",
        "sources": ["glm-east"],
        "params": "test",
    }


def track(pipeline: Pipeline, *cells: dict[str, object]) -> None:
    """Writes whole hours, as the storm catalog does."""
    catalog = pipeline.lake.catalog()
    sync_table(catalog, STORM_TRACKS)
    table = catalog.load_table(STORM_TRACKS.identifier)
    hours = {c["window_start"] for c in cells}
    for hour in hours:
        assert isinstance(hour, datetime)
        rows = [c for c in cells if c["window_start"] == hour]
        table.overwrite(
            pa.Table.from_pylist(rows, schema=table.schema().as_arrow()),
            overwrite_filter=_between("window_start", hour, hour + HOUR),
        )


def name_storms(pipeline: Pipeline, published: list[str], **closed: bool) -> None:
    catalog = pipeline.lake.catalog()
    for definition in (STORM_NAMES, STORM_LEVELS):
        sync_table(catalog, definition)
        table = catalog.load_table(definition.identifier)
        rows = [
            {field.name: None for field in table.schema().fields}
            | {
                "storm_id": storm,
                "storm_start": D0 - 2 * DAY,
                "day": (D0 - 2 * DAY).date(),
                "slug": f"slug-{storm}",
                "name": storm.title(),
                "label": storm.title(),
                "offshore": False,
                "lat": 0.0,
                "lon": 0.0,
                "geodata": "test",
                "closed": over,
                "level_source": "glm-east",
                "flashes": 1234,
                "peak_rate": 9,
                "score": 1.0,
                "level": 4,
                "level_name": "Intense",
                "level_rule": "test",
            }
            for storm, over in closed.items()
        ]
        columns = table.schema().as_arrow()
        kept = [{name: row[name] for name in columns.names} for row in rows]
        table.overwrite(pa.Table.from_pylist(kept, schema=columns))
    body = json.dumps([f"slug-{storm}" for storm in published]).encode()
    ObjectCatalogStore(BUCKET[0]).put(PUBLISHED_PATH, body, {})


def test_storms_follow_the_cities_they_passed_over(pipeline: Pipeline) -> None:
    lat, lon = next((c.lat, c.lon) for c in city_list().cities if c.slug == "guayaquil")
    west = [(lat, lon - km / KM_PER_DEGREE / np.cos(np.radians(lat))) for km in (0, 18, 30, 60)]
    evening = D0 - DAY
    track(
        pipeline,
        cell("crossing", evening, west[3]),
        cell("crossing", evening + HOUR, west[2]),
        cell("crossing", evening + 2 * HOUR, west[0]),
        cell("crossing", evening + 3 * HOUR, west[2]),
        cell("quiet", evening + 6 * HOUR, west[0]),
        cell("single", evening + 9 * HOUR, west[1]),
        cell("active", evening + 9 * HOUR, west[0]),
        cell("hidden", evening + 9 * HOUR, west[0]),
    )
    over = {"crossing": True, "quiet": True, "single": True, "active": False, "hidden": True}
    name_storms(pipeline, ["crossing", "quiet", "single", "active"], **over)
    # No flash near the city while "quiet" was over it.
    pipeline.add(
        *signs_of_life(D0 - DAY, 40),
        *(("glm-east", evening + h * HOUR + MINUTE, GUAYAQUIL) for h in (2, 9)),
        ("glm-east", evening + 6 * HOUR + MINUTE, west[3]),
    )
    storms = city_details(pipeline, NOW)["guayaquil"].storms
    assert [(s.slug, s.name, s.distance_km) for s in storms] == [
        ("slug-single", "Single", 8.0),
        ("slug-crossing", "Crossing", 0.0),
    ]
    single, crossing = storms
    assert (single.start, single.end) == (
        evening + 9 * HOUR + 5 * MINUTE,
        evening + 9 * HOUR + 55 * MINUTE,
    )
    assert (crossing.start, crossing.end) == (
        evening + HOUR + 5 * MINUTE,
        evening + 3 * HOUR + 55 * MINUTE,
    )
    assert crossing.closest == evening + 2 * HOUR + 30 * MINUTE
    assert (crossing.flashes, crossing.level, crossing.level_name) == (1234, 4, "Intense")
    rows = pipeline.passages()
    assert set(rows["storm_id"]) == {"crossing", "quiet", "single", "active", "hidden"}

    # The hour is tracked again: the storm was further.
    track(pipeline, cell("single", evening + 9 * HOUR, west[2]))
    again = storm_passages.update(pipeline.lake.catalog())
    assert again.metadata is not None and again.metadata["hours"] == 1
    storms = city_details(pipeline, NOW)["guayaquil"].storms
    assert [(s.slug, s.distance_km) for s in storms] == [
        ("slug-single", 20.0),
        ("slug-crossing", 0.0),
    ]
    assert pipeline.passages().filter(pl.col("storm_id") == "active").is_empty()


def test_an_outline_across_the_antimeridian_is_measured_from_both_sides() -> None:
    city = city_list().cities[0]
    for lon in (179.9, -179.9):
        suva = city.model_copy(update={"lat": -18.0, "lon": lon})
        cells = pl.DataFrame([cell("x", D0, (-18.0, 180.0), 5), cell("y", D0, (-18.0, 179.0), 5)])
        close = cells.filter(storm_passages.near_box(cells, suva))
        assert close["storm_id"].to_list() == ["x"]
        distance = storm_passages.outline_km(cells["hull"].to_list(), suva)
        assert distance[0] == pytest.approx(5.57, abs=0.05) and distance[1] > 80


def test_the_busiest_night_fits_in_a_city_file() -> None:
    city = next(c for c in city_list().cities if c.slug == "mar-del-plata")
    n = 40_000
    rng = np.random.default_rng(1)
    start = D0 - HOUR
    flashes = pl.DataFrame(
        {
            "event_time": [start + timedelta(seconds=float(s)) for s in rng.uniform(0, 43200, n)],
            "lat": city.lat + rng.uniform(-0.5, 0.5, n),
            "lon": city.lon + rng.uniform(-0.6, 0.6, n),
        }
    )
    drawn = city_feed.city_map(city, start, start + 12 * HOUR, flashes)
    assert drawn is not None and drawn.one_in == 27 and len(drawn.minute) <= 1500
    assert drawn.minute == sorted(drawn.minute)
    busy = CityPeriod(
        start=start,
        end=start + 25 * HOUR,
        flashes=99_999,
        within_50_km=99_999,
        completeness=0.999,
        first=NOW,
        last=NOW,
        peak=CityPeak(start=NOW, flashes=9_999),
        hours=[9_999] * 25,
    )
    day = CityDay(day="2026-07-15", flashes=99_999, within_50_km=99_999, completeness=0.999)
    detail = CityDetail(
        schema_version=SCHEMA_VERSION,
        published_at=NOW,
        until=NOW,
        id=city.id,
        night=busy,
        night_before=busy,
        today=busy,
        last_lightning=busy,
        days=[day] * 30,
        map=drawn,
        storms=[
            CityStorm(
                slug="x" * 60,
                name="x" * 60,
                flashes=999_999,
                level=5,
                level_name="Exceptional",
                start=NOW,
                end=NOW,
                closest=NOW,
                distance_km=24.9,
            )
        ]
        * 10,
        picture=CityPicture(path=f"cities/{'x' * 60}.png", start=start, flashes=99_999),
    )
    assert len(detail.model_dump_json()) < CITY_DETAIL_MAX_BYTES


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
        utc_offset=-10,
        first_day="2026-07-15",
        days=[day] * 30,  # type: ignore[list-item]
        latest_storms=[storm] * 5,
        biggest_storms=[storm] * 5,
    )
    assert len(detail.model_dump_json().encode()) < REGION_DETAIL_MAX_BYTES
    assert len(country_list().countries) * 90 < REGION_INDEX_MAX_BYTES
    city = NightCity(id=99_999_999, name="x" * 20, flashes=99_999)
    night = RegionNight(
        code="FR",
        start=NOW,
        end=NOW,
        utc_offset=-10,
        flashes=9_999_999,
        completeness=0.123,
        cities=[city] * 5,
    )
    # A fifth of the countries at most have five cities under lightning the same night.
    calm = night.model_copy(update={"cities": []})
    everyone = [night] * 50 + [calm] * 111
    nights = RegionNights(
        schema_version=SCHEMA_VERSION, published_at=NOW, until=NOW, nights=everyone
    )
    assert len(nights.model_dump_json().encode()) < REGION_NIGHTS_MAX_BYTES


def test_nothing_is_published_without_flashes(pipeline: Pipeline) -> None:
    pipeline.hourly(NOW)
    pipeline.files(NOW)
    assert WRITES == []
