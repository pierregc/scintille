"""The countries with published figures, shared with the site."""

from functools import cache
from importlib.resources import files

from scintille_contract.models import CountryList

REGION_INDEX_MAX_BYTES = 32 * 1024
REGION_DETAIL_MAX_BYTES = 16 * 1024
REGION_NIGHTS_MAX_BYTES = 64 * 1024


@cache
def country_list() -> CountryList:
    path = files("scintille_contract").joinpath("countries.json")
    return CountryList.model_validate_json(path.read_bytes())
