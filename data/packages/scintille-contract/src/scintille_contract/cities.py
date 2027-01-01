"""The cities with a page of their own, shared with the site."""

from functools import cache
from importlib.resources import files

from scintille_contract.models import CityList

CITY_DETAIL_MAX_BYTES = 32 * 1024
CITY_MAP_FLASHES = 1500


@cache
def city_list() -> CityList:
    path = files("scintille_contract").joinpath("cities.json")
    return CityList.model_validate_json(path.read_bytes())
