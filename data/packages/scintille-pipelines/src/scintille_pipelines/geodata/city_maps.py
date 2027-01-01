"""The still map under the flashes of a city page and picture: coast, rivers, borders and towns
within 60 km, in hundreds of metres east and north of the centre, as `CityMap` places flashes.

Shapes come from Natural Earth 10m, towns from `places.tsv.gz`. Shared with the site.
"""

import json
from collections.abc import Iterable, Mapping, Sequence
from typing import Any

import numpy as np
import shapely
from scintille_contract.models import City
from shapely.geometry import shape

from ..cities import Cities
from ..geocoding import EARTH_RADIUS_KM

#: Half of the square cut around the centre, and of the part a map shows.
CUT, SHOWN = 620, 500
#: Shapes are thinned to this, under a pixel on a page.
DETAIL = 3
#: Room of a label at its largest, on a phone.
LETTER, LINE, GAP = 21, 44, 16
MAX_TOWNS = 8
#: GeoNames ids: names nobody uses there, and a town drawn 60 km from where it is.
LOCAL_NAMES = {3658192: "Durán", 3437665: "Ñemby"}
MISPLACED = [3658053]

#: Natural Earth layers by what they are on a map. The land comes with its holes as rings.
LAYERS: dict[str, Sequence[str]] = {
    "land": ("land", "minor_islands"),
    "lakes": ("lakes",),
    "rivers": ("rivers_lake_centerlines",),
    "borders": ("admin_0_boundary_lines_land",),
    "regions": ("admin_1_states_provinces_lines",),
}
Box = tuple[float, float, float, float]


def to_map(city: City, points: np.ndarray) -> np.ndarray:
    """Longitudes and latitudes to hundreds of metres from the centre."""
    degree = np.radians(EARTH_RADIUS_KM) * 10
    scale = [degree * np.cos(np.radians(city.lat)), degree]
    return np.asarray((points - [city.lon, city.lat]) * scale)


def paths(geometry: Any) -> list[list[int]]:
    """Lines and rings as x, y, x, y…"""
    parts = shapely.get_parts(geometry)
    polygons = [p for p in parts if p.geom_type == "Polygon"]
    lines = [p for p in parts if p.geom_type in ("LineString", "LinearRing")]
    lines += [ring for p in polygons for ring in (p.exterior, *p.interiors)]
    rows = [np.rint(shapely.get_coordinates(line)).astype(int) for line in lines]
    return sorted((row.ravel().tolist() for row in rows if len(row) > 1), key=len, reverse=True)


def layer(city: City, geometries: Iterable[Any]) -> list[list[int]]:
    cut = shapely.box(-CUT, -CUT, CUT, CUT)
    near = [shapely.transform(g, lambda points: to_map(city, points)) for g in geometries]
    whole = shapely.union_all([shapely.make_valid(g).intersection(cut) for g in near])
    if whole.geom_type.endswith("LineString"):
        whole = shapely.line_merge(whole)
    return paths(shapely.simplify(whole, DETAIL))


def label(x: float, y: float, name: str, left: bool) -> Box:
    width = GAP + LETTER * len(name)
    return (x - width, y - LINE / 2, x + GAP, y + LINE / 2) if left else (
        x - GAP, y - LINE / 2, x + width, y + LINE / 2
    )  # fmt: skip


def apart(a: Box, b: Box) -> bool:
    return a[2] < b[0] or b[2] < a[0] or a[3] < b[1] or b[3] < a[1]


def towns(city: City, places: Cities) -> list[dict[str, Any]]:
    """The largest towns whose names fit beside each other and the city's own."""
    spots = np.rint(to_map(city, np.column_stack([places.lon, places.lat]))).astype(int)
    inside = np.abs(spots).max(axis=1) < SHOWN - LINE / 2
    shown = np.flatnonzero(inside & ~np.isin(places.ids, [city.id, *MISPLACED]))
    taken = [label(0, 0, city.name, False)]
    out: list[dict[str, Any]] = []
    for i in shown[np.argsort(-places.population[shown], kind="stable")]:
        (east, north), place = spots[i].tolist(), int(places.ids[i])
        name = LOCAL_NAMES.get(place, str(places.names[i]))
        for left in (False, True):
            box = label(east, north, name, left)
            if box[0] > -SHOWN and box[2] < SHOWN and all(apart(box, other) for other in taken):
                taken.append(box)
                out.append({"name": name, "east": east, "north": north, "left": left})
                break
        if len(out) == MAX_TOWNS:
            break
    return out


def city_maps(cities: Sequence[City], raw: Mapping[str, bytes]) -> dict[str, Any]:
    trees = {}
    for names in LAYERS.values():
        for name in names:
            features = json.loads(raw[f"ne_10m_{name}.geojson"])["features"]
            trees[name] = shapely.STRtree([shape(f["geometry"]) for f in features if f["geometry"]])
    out: dict[str, Any] = {}
    for city in cities:
        # A degree covers the cut at any latitude with a city.
        around = shapely.box(city.lon - 1, city.lat - 1, city.lon + 1, city.lat + 1)
        found = {
            kind: [trees[n].geometries[i] for n in names for i in trees[n].query(around)]
            for kind, names in LAYERS.items()
        }
        out[city.slug] = {kind: layer(city, shapes) for kind, shapes in found.items()}
        out[city.slug]["towns"] = towns(city, Cities.load())
    return out


def dumps(maps: dict[str, Any]) -> str:
    """One city per line."""
    lines = [
        f"{json.dumps(slug)}:{json.dumps(city, ensure_ascii=False, separators=(',', ':'))}"
        for slug, city in maps.items()
    ]
    return "{\n" + ",\n".join(lines) + "\n}\n"
