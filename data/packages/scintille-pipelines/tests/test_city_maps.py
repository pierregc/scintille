import json
from pathlib import Path

import pytest
import scintille_pipelines.geodata
from scintille_contract.cities import city_list
from scintille_contract.models import City
from scintille_pipelines.geodata.city_maps import GAP, LAYERS, LETTER, SHOWN, city_maps

MAPS = json.loads(
    (Path(scintille_pipelines.geodata.__file__).parent / "city_maps.json").read_bytes()
)
CITIES = {city.slug: city for city in city_list().cities}


def test_every_city_has_a_map() -> None:
    assert list(MAPS) == list(CITIES), "run scintille_pipelines.geodata.build --cities"


@pytest.mark.parametrize("slug", MAPS)
def test_the_names_of_the_towns_stay_on_the_map_and_apart(slug: str) -> None:
    towns = MAPS[slug]["towns"]
    assert CITIES[slug].name not in {town["name"] for town in towns}
    for town in towns:
        width = GAP + LETTER * len(town["name"])
        end = town["east"] + (-width if town["left"] else width)
        assert max(abs(town["east"]), abs(town["north"]), abs(end)) <= SHOWN


def test_shapes_are_cut_around_the_city_in_hundreds_of_metres() -> None:
    empty = json.dumps({"features": []}).encode()
    raw = {f"ne_10m_{name}.geojson": empty for names in LAYERS.values() for name in names}
    # Everything south of the city, and a border along its meridian.
    land = {"type": "Polygon", "coordinates": [[[8, -2], [12, -2], [12, 0], [8, 0], [8, -2]]]}
    border = {"type": "LineString", "coordinates": [[10, -5], [10, 5]]}
    raw["ne_10m_land.geojson"] = json.dumps({"features": [{"geometry": land}]}).encode()
    raw["ne_10m_admin_0_boundary_lines_land.geojson"] = json.dumps(
        {"features": [{"geometry": border}]}
    ).encode()
    city = City(
        id=1, slug="here", country="BR", name="Here", lat=0, lon=10,
        time_zone="UTC", language="pt", source="glm-east",
    )  # fmt: skip
    found = city_maps([city], raw)["here"]
    [ring] = found["land"]
    assert (min(ring[::2]), max(ring[::2])) == (-620, 620)
    assert (min(ring[1::2]), max(ring[1::2])) == (-620, 0)
    assert found["borders"] == [[0, -620, 0, 620]]
    assert found["rivers"] == []
