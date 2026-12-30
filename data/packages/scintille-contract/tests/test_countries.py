from pathlib import Path

from scintille_contract.countries import (
    REGION_DETAIL_MAX_BYTES,
    REGION_INDEX_MAX_BYTES,
    REGION_NIGHTS_MAX_BYTES,
    country_list,
)
from scintille_contract.models import RegionDetail, RegionIndex, RegionNights
from scintille_contract.ownership import MASK_VERSION

FIXTURES = Path(__file__).parents[4] / "fixtures" / "regions"
COUNTRIES = {c.code: c for c in country_list().countries}


def test_countries_have_one_code_and_one_address() -> None:
    countries = country_list().countries
    assert [c.code for c in countries] == sorted(COUNTRIES)
    assert len({c.slug for c in countries}) == len(countries) == 161


def test_coverage_follows_the_satellites() -> None:
    assert country_list().mask_version == MASK_VERSION, "run scintille_pipelines.geodata.build"
    for c in COUNTRIES.values():
        assert c.best_source == c.satellites[0].source
        assert sum(s.counted for s in c.satellites) <= c.coverage + 0.02
        assert all(s.counted <= s.seen + 0.002 for s in c.satellites)
    partly = {code for code, c in COUNTRIES.items() if c.coverage < 1}
    assert partly == {"CA", "GL", "IN", "KG", "KZ", "NO", "NZ", "RU", "SB", "US"}


def test_neighbours_are_listed_and_mutual() -> None:
    for c in COUNTRIES.values():
        assert all(c.code in COUNTRIES[n].neighbours for n in c.neighbours)
    assert COUNTRIES["PT"].neighbours == ["ES"]


def test_overseas_france_is_apart() -> None:
    assert COUNTRIES["GF"].slug == "french-guiana"
    assert COUNTRIES["GF"].continent == "south-america"
    assert COUNTRIES["GF"].neighbours == ["BR", "SR"]
    assert "BR" not in COUNTRIES["FR"].neighbours
    assert {"GP", "MQ", "RE"} < COUNTRIES.keys()
    assert "YT" not in COUNTRIES


def test_fixtures_cover_the_four_cases() -> None:
    body = (FIXTURES / "index.json").read_bytes()
    index = RegionIndex.model_validate_json(body)
    assert len(body) < REGION_INDEX_MAX_BYTES
    assert [r.code for r in index.regions] == list(COUNTRIES)
    details = {}
    for path in FIXTURES.glob("??.json"):
        assert path.stat().st_size < REGION_DETAIL_MAX_BYTES
        details[path.stem] = RegionDetail.model_validate_json(path.read_bytes())
        assert details[path.stem].code == path.stem
    assert details.keys() == {"BR", "CA", "FR", "IN", "IS", "NG", "US"}
    assert len(details["BR"].biggest_storms) == 5
    assert not details["IS"].latest_storms and sum(d.flashes for d in details["IS"].days) < 10
    assert COUNTRIES["CA"].coverage < 1
    assert min(d.completeness or 0 for d in details["NG"].days) < 0.5


def test_the_night_fixture_covers_calm_and_partial_nights() -> None:
    body = (FIXTURES / "nights.json").read_bytes()
    nights = {n.code: n for n in RegionNights.model_validate_json(body).nights}
    assert len(body) < REGION_NIGHTS_MAX_BYTES
    assert list(nights) == [code for code in COUNTRIES if code != "NZ"]
    assert len(nights["BR"].cities) == 5
    assert nights["IS"].flashes == 0 and not nights["IS"].cities
    assert nights["NG"].completeness < 0.9
