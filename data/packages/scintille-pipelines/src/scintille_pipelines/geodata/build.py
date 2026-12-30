"""Rebuilds the embedded geocoding reference from Natural Earth and GeoNames, the list of countries
and the still maps of the city pages from Natural Earth.

Run from `data/`: `uv run python -m scintille_pipelines.geodata.build [download dir]`, with
`--countries` for the list of countries and its borders alone, `--cities` for the maps alone.
"""

import argparse
import csv
import gzip
import hashlib
import io
import json
import urllib.request
import zipfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import scintille_contract
import shapely
from scintille_contract.cities import city_list
from scintille_contract.models import CountryList
from shapely.geometry import mapping, shape

from ..cities import Cities
from . import city_maps
from .country_list import country_list, dumps, names_and_continents, territories

HERE = Path(__file__).parent
COUNTRY_LIST = Path(scintille_contract.__file__).parent / "countries.json"
NATURAL_EARTH = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson"
#: Natural Earth releases are tagged, so their checksums are pinned.
PINNED: dict[str, tuple[str, str]] = {
    "ne_50m_admin_0_countries.geojson": (
        f"{NATURAL_EARTH}/ne_50m_admin_0_countries.geojson",
        "3e458fc036ad0a66411f2c1e6cac49c5d7bfb81cb1123bc513b22511a2b7fdeb",
    ),
    "ne_50m_admin_0_map_units.geojson": (
        f"{NATURAL_EARTH}/ne_50m_admin_0_map_units.geojson",
        "b8d421aca6e9e08e8cdf09cc26af111cc3e0deba4fe915611d58ade71e8a4db0",
    ),
    "ne_10m_geography_marine_polys.geojson": (
        f"{NATURAL_EARTH}/ne_10m_geography_marine_polys.geojson",
        "53f865e8ffa966cdd402145c82c5cd14ee7ce974cd0eb9a3f59f03a4cfd2d66c",
    ),
}
#: The layers of the still maps, at the scale of a city.
CITY_LAYERS = {
    "land": "1ac90796408bc6ad6911d69448485d3c4dbf2190370080368a09976e1c9f7416",
    "minor_islands": "8c933ca7a4760256bdc46408355706e39764b0fa01c160c28888b90b4faec29f",
    "lakes": "2d036f53dedec578001c5c30c2959ee7d4eebc1306900fa4367c49929ec8f2d9",
    "rivers_lake_centerlines": "bb854a900ecbd3b408df46d5e16e3e0f974ba55993f9d8b5c26e855273c0905a",
    "admin_0_boundary_lines_land": "74d9c16229c095fde65943a9919e337682f044bcebccb120764f38edf3b70f4a",  # noqa: E501
    "admin_1_states_provinces_lines": "1a1f30ccaaf4cc9c4bde34266f0b8cbb955d3a4cf254b756912255f2ec7c75b6",  # noqa: E501
}
#: GeoNames dumps are rebuilt daily: their checksums are recorded in the manifest instead.
GEONAMES = {
    "cities15000.zip": "https://download.geonames.org/export/dump/cities15000.zip",
    "admin1CodesASCII.txt": "https://download.geonames.org/export/dump/admin1CodesASCII.txt",
}
MARINE_KINDS = {
    "ocean", "sea", "gulf", "bay", "strait", "sound", "channel", "lagoon", "fjord", "inlet"
}  # fmt: skip
SKIPPED_PLACES = {"PPLX", "PPLH", "PPLQ", "PPLW"}
DIGITS = 3


def fetch(directory: Path, name: str, url: str) -> bytes:
    path = directory / name
    if not path.exists():
        with urllib.request.urlopen(url, timeout=120) as response:
            path.write_bytes(response.read())
    return path.read_bytes()


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def write_gzip(path: Path, text: str) -> None:
    with path.open("wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", mtime=0) as out:
        out.write(text.encode())


def feature_collection(features: list[dict[str, Any]]) -> str:
    return json.dumps({"type": "FeatureCollection", "features": features}, separators=(",", ":"))


def rounded(geometry: dict[str, Any]) -> dict[str, Any]:
    geom = shapely.make_valid(shapely.set_precision(shape(geometry), 10**-DIGITS))
    return dict(mapping(geom))


def countries(data: bytes) -> list[dict[str, Any]]:
    out = []
    for feature in json.loads(data)["features"]:
        p = feature["properties"]
        code = p["ISO_A2_EH"] if p["ISO_A2_EH"] != "-99" else None
        out.append(
            {
                "type": "Feature",
                "properties": {"code": code, "name": p["NAME_EN"]},
                "geometry": rounded(feature["geometry"]),
            }
        )
    return out


def marine(data: bytes) -> list[dict[str, Any]]:
    out = []
    for feature in json.loads(data)["features"]:
        p = feature["properties"]
        if p["featurecla"] not in MARINE_KINDS or not p["name"]:
            continue
        # `name` keeps "North"/"South" for oceans, `name_en` is English for the rest.
        name = p["name"].title() if p["featurecla"] == "ocean" else p["name_en"]
        out.append(
            {
                "type": "Feature",
                "properties": {"name": name, "kind": p["featurecla"]},
                "geometry": rounded(feature["geometry"]),
            }
        )
    return out


def places(cities: bytes, admin1: bytes, borders: list[dict[str, Any]]) -> str:
    regions = {}
    for row in csv.reader(io.StringIO(admin1.decode()), delimiter="\t"):
        regions[row[0]] = row[1]
    with zipfile.ZipFile(io.BytesIO(cities)) as archive:
        text = archive.read("cities15000.txt").decode()
    rows = []
    for row in csv.reader(io.StringIO(text), delimiter="\t", quoting=csv.QUOTE_NONE):
        if row[7] in SKIPPED_PLACES:
            continue
        region = regions.get(f"{row[8]}.{row[10]}")
        place = (row[1], float(row[4]), float(row[5]), row[8], region, row[14], row[17])
        rows.append((int(row[0]), *place))
    rows.sort()
    by_code = {f["properties"]["code"]: f["properties"]["name"] for f in borders}
    tree = shapely.STRtree([shape(f["geometry"]) for f in borders])
    # Territories with their own GeoNames code (GF, RE…) take the border they lie in or next to.
    points = shapely.points([r[3] for r in rows], [r[2] for r in rows])
    found, index = tree.query_nearest(points, max_distance=0.5)
    nearest = dict(zip(found.tolist(), index.tolist(), strict=True))
    out = io.StringIO()
    writer = csv.writer(out, delimiter="\t", lineterminator="\n")
    writer.writerow(["name", "lat", "lon", "country", "region", "population", "id", "timezone"])
    for i, (geoname, name, lat, lon, code, region, population, zone) in enumerate(rows):
        country = by_code.get(code) or (
            borders[nearest[i]]["properties"]["name"] if i in nearest else ""
        )
        position = (round(lat, DIGITS), round(lon, DIGITS))
        writer.writerow([name, *position, country, region or "", population, geoname, zone])
    return out.getvalue()


def natural_earth(
    directory: Path, layers: dict[str, tuple[str, str]] = PINNED
) -> tuple[dict[str, bytes], dict[str, dict[str, str]]]:
    raw: dict[str, bytes] = {}
    sources: dict[str, dict[str, str]] = {}
    for name, (url, pinned) in layers.items():
        raw[name] = fetch(directory, name, url)
        if sha256(raw[name]) != pinned:
            raise ValueError(f"{name} does not match its pinned checksum")
        sources[name] = {"url": url, "sha256": pinned}
    return raw, sources


def build_countries(raw: dict[str, bytes], borders: list[dict[str, Any]]) -> None:
    """The borders that differ from `countries.geojson.gz`, then the list shared with the site."""
    features = json.loads(raw["ne_50m_admin_0_countries.geojson"])["features"]
    units = json.loads(raw["ne_50m_admin_0_map_units.geojson"])["features"]
    own = [
        {"type": "Feature", "properties": {"code": code}, "geometry": rounded(mapping(geometry))}
        for code, geometry in territories(features, units)
    ]
    write_gzip(HERE / "territories.geojson.gz", feature_collection(own))
    published = {}
    if COUNTRY_LIST.exists():
        current = CountryList.model_validate_json(COUNTRY_LIST.read_bytes())
        published = {c.code: c.slug for c in current.countries}
    shapes = {
        f["properties"]["code"]: shape(f["geometry"])
        for f in [*borders, *own]
        if f["properties"]["code"]
    }
    zones = Cities.load().country_zones()
    listed = country_list(shapes, names_and_continents(features, units), published, zones)
    COUNTRY_LIST.write_text(dumps(listed), encoding="utf-8")


def build_city_maps(directory: Path) -> None:
    layers = {
        f"ne_10m_{name}.geojson": (f"{NATURAL_EARTH}/ne_10m_{name}.geojson", pinned)
        for name, pinned in CITY_LAYERS.items()
    }
    raw, _ = natural_earth(directory, layers)
    maps = city_maps.city_maps(city_list().cities, raw)
    (HERE / "city_maps.json").write_text(city_maps.dumps(maps), encoding="utf-8")


def main(directory: Path, only: str | None = None) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    if only == "cities":
        build_city_maps(directory)
        return
    raw, sources = natural_earth(directory)
    borders = countries(raw["ne_50m_admin_0_countries.geojson"])
    if only == "countries":
        build_countries(raw, borders)
        return
    for name, url in GEONAMES.items():
        raw[name] = fetch(directory, name, url)
        sources[name] = {"url": url, "sha256": sha256(raw[name])}
    write_gzip(HERE / "countries.geojson.gz", feature_collection(borders))
    seas = marine(raw["ne_10m_geography_marine_polys.geojson"])
    write_gzip(HERE / "marine.geojson.gz", feature_collection(seas))
    table = places(raw["cities15000.zip"], raw["admin1CodesASCII.txt"], borders)
    write_gzip(HERE / "places.tsv.gz", table)
    build_countries(raw, borders)
    build_city_maps(directory)
    manifest = {
        "version": f"ne-5.1.2+geonames-{datetime.now(UTC).date().isoformat()}",
        "sources": sources,
    }
    (HERE / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Rebuilds the embedded reference data.")
    parser.add_argument(
        "directory", nargs="?", type=Path, default=Path.home() / ".cache" / "scintille"
    )
    for part, text in {"countries": "the list of countries", "cities": "the city maps"}.items():
        parser.add_argument(
            f"--{part}", dest="only", action="store_const", const=part, help=f"only {text}"
        )
    args = parser.parse_args()
    main(args.directory, args.only)
