"""The list of countries with published figures, from Natural Earth and the coverage map."""

import json
from collections.abc import Mapping, Sequence
from typing import Any

import numpy as np
import shapely
from scintille_contract import coverage, ownership
from scintille_contract.models import (
    Continent,
    Country,
    CountryList,
    CountryNames,
    CountrySatellite,
    CountryView,
)
from shapely.geometry import shape
from shapely.geometry.base import BaseGeometry

from ..geocoding import EARTH_RADIUS_KM, _unit, slugify

NATURAL_EARTH = "5.1.2"
MIN_AREA_KM2 = 1000.0
MIN_COVERAGE = 0.1
MIN_SEEN = 0.01
LANGUAGES = ("en", "fr", "es", "pt", "it", "de")
#: Common names where Natural Earth has the official or an old one.
SHORT_NAMES = {
    ("US", "en"): "United States",
    ("US", "it"): "Stati Uniti",
    ("BS", "en"): "Bahamas",
    ("GM", "en"): "Gambia",
    ("CY", "de"): "Zypern",
    ("IE", "pt"): "Irlanda",
    ("SZ", "es"): "Esuatini",
    ("SZ", "it"): "Eswatini",
}
#: Nobody lives there but researchers.
UNINHABITED = {"AQ", "GS", "TF"}
#: No ISO code of their own: counted with the country whose code covers them.
WITHIN = {"SOL": "SO", "CYN": "CY"}
#: Overseas parts Natural Earth draws inside France, each with its own ISO code.
OVERSEAS = {"GF", "GP", "MQ", "RE", "YT"}
CONTINENTS: dict[str, Continent] = {
    "Africa": "africa",
    "Asia": "asia",
    "Europe": "europe",
    "North America": "north-america",
    "South America": "south-america",
    "Oceania": "oceania",
}
BORDER_DEG = 0.01
#: Half the vertical field of view of the globe's camera, and the share of it a country fills.
HALF_FOV_DEG = 17.5
FILL = 0.8
MIN_ALTITUDE_KM = 400
#: An island this close to the main part is framed with it, further ones only within its size.
NEARBY_KM = 500.0

type Properties = Mapping[str, Any]


def territories(
    countries: Sequence[dict[str, Any]], units: Sequence[dict[str, Any]]
) -> list[tuple[str, BaseGeometry]]:
    """Borders that differ from the countries file: France without its overseas parts, these parts,
    and the countries that take in a place without a code."""
    out = [
        (p["ISO_A2_EH"], shape(f["geometry"]))
        for f in units
        if (p := f["properties"])["ADM0_A3"] == "FRA" and p["ISO_A2_EH"] in {"FR", *OVERSEAS}
    ]
    by_code = {f["properties"]["ISO_A2_EH"]: f for f in countries}
    for f in countries:
        code = WITHIN.get(f["properties"]["ADM0_A3"])
        if code is not None:
            whole = shapely.union_all([shape(f["geometry"]), shape(by_code[code]["geometry"])])
            out.append((code, whole))
    return sorted(out, key=lambda item: item[0])


def names_and_continents(
    countries: Sequence[dict[str, Any]], units: Sequence[dict[str, Any]]
) -> dict[str, Properties]:
    out = {f["properties"]["ISO_A2_EH"]: f["properties"] for f in countries}
    out |= {
        p["ISO_A2_EH"]: p
        for f in units
        if (p := f["properties"])["ADM0_A3"] == "FRA" and p["ISO_A2_EH"] in OVERSEAS
    }
    return out


def area_km2(geometry: BaseGeometry) -> float:
    """Area on the sphere, through a cylindrical equal-area projection."""

    def project(lonlat: np.ndarray) -> np.ndarray:
        rad = np.radians(lonlat)
        return EARTH_RADIUS_KM * np.column_stack([rad[:, 0], np.sin(rad[:, 1])])

    return float(shapely.transform(shapely.segmentize(geometry, 0.25), project).area)


def footprints() -> dict[str, BaseGeometry]:
    return {
        f["properties"]["source"]: shape(f["geometry"])
        for f in coverage.geojson()["features"]
        if f["properties"]["kind"] == "footprint"
    }


def owned_zones() -> dict[str, BaseGeometry]:
    return {
        f["properties"]["source"]: shape(f["geometry"]) for f in ownership.geojson()["features"]
    }


def share(part: BaseGeometry, whole: BaseGeometry) -> float:
    return round(min(1.0, area_km2(shapely.intersection(whole, part)) / area_km2(whole)), 3)


def satellites(geometry: BaseGeometry) -> list[CountrySatellite]:
    zones = owned_zones()
    rows = [
        CountrySatellite(
            source=source,  # type: ignore[arg-type]
            seen=share(view, geometry),
            counted=share(zones[source], geometry),
        )
        for source, view in footprints().items()
    ]
    rows = [row for row in rows if row.seen >= MIN_SEEN]
    return sorted(rows, key=lambda row: (-row.counted, -row.seen))


def cap(geometry: BaseGeometry) -> tuple[np.ndarray, float]:
    """Centre (unit vector) and angular radius of a small circle around every vertex."""
    lonlat = shapely.get_coordinates(geometry)
    points = _unit(lonlat[:, 1], lonlat[:, 0])
    centre = points.mean(axis=0)
    centre /= np.linalg.norm(centre)
    for i in range(1, 500):
        farthest = points[np.argmin(points @ centre)]
        centre = centre + (farthest - centre) / (i + 1)
        centre /= np.linalg.norm(centre)
    return centre, float(np.arccos(np.clip((points @ centre).min(), -1, 1)))


def view(seen: BaseGeometry) -> CountryView:
    """Frames the largest part and what lies near it, so Alaska or Svalbard do not widen it."""
    parts = sorted(
        (g for g in shapely.get_parts(seen) if g.geom_type == "Polygon"), key=area_km2, reverse=True
    )
    centre, radius = cap(parts[0])
    reach = max(1.5 * radius, NEARBY_KM / EARTH_RADIUS_KM)
    middles = [g.representative_point() for g in parts]
    away = _unit(np.array([m.y for m in middles]), np.array([m.x for m in middles])) @ centre
    near = [g for g, cos in zip(parts, away, strict=True) if cos >= np.cos(reach)]
    centre, radius = cap(shapely.union_all(near))
    height = np.sin(radius) / (FILL * np.tan(np.radians(HALF_FOV_DEG))) - (1 - np.cos(radius))
    return CountryView(
        lat=round(float(np.degrees(np.arcsin(centre[2]))), 2),
        lon=round(float(np.degrees(np.arctan2(centre[1], centre[0]))), 2),
        altitude_km=max(MIN_ALTITUDE_KM, round(EARTH_RADIUS_KM * height / 50) * 50),
    )


def display_name(properties: Properties, language: str) -> str:
    name = str(properties[f"NAME_{language.upper()}"])
    name = SHORT_NAMES.get((properties["ISO_A2_EH"], language), name)
    # "îles Féroé" in the middle of a sentence, "Îles Féroé" in a title.
    return name[0].upper() + name[1:] if name[:2].islower() else name


def listed(borders: Mapping[str, BaseGeometry]) -> dict[str, float]:
    """Share of the area satellites see, for each country large and visible enough to count."""
    everything = shapely.union_all(list(footprints().values()))
    out = {}
    for code in sorted(borders.keys() - UNINHABITED):
        if area_km2(borders[code]) >= MIN_AREA_KM2:
            covered = share(everything, borders[code])
            if covered >= MIN_COVERAGE:
                out[code] = covered
    return out


def country_list(
    borders: Mapping[str, BaseGeometry],
    properties: Mapping[str, Properties],
    slugs: Mapping[str, str],
    zones: Mapping[str, str],
) -> CountryList:
    """`slugs` are the ones already published: they win over the name."""
    everything = shapely.union_all(list(footprints().values()))
    covered = listed(borders)
    codes = list(covered)
    shapes = np.array([borders[c] for c in codes])
    touching = shapely.STRtree(shapes).query(shapes, predicate="dwithin", distance=BORDER_DEG)
    countries = []
    for i, code in enumerate(codes):
        geometry, p = borders[code], properties[code]
        names = {language: display_name(p, language) for language in LANGUAGES}
        seen_by = satellites(geometry)
        countries.append(
            Country(
                code=code,
                slug=slugs.get(code) or slugify(names["en"]),
                names=CountryNames(**names),
                # Islands Natural Earth puts in the "open ocean" have a UN region.
                continent=CONTINENTS[
                    p["CONTINENT"] if p["CONTINENT"] in CONTINENTS else p["REGION_UN"]
                ],
                time_zone=zones[code],
                view=view(shapely.intersection(geometry, everything)),
                coverage=covered[code],
                best_source=seen_by[0].source,
                satellites=seen_by,
                neighbours=sorted(codes[j] for j in touching[1][touching[0] == i] if j != i),
            )
        )
    return CountryList(
        natural_earth=NATURAL_EARTH, mask_version=ownership.MASK_VERSION, countries=countries
    )


def dumps(countries: CountryList) -> str:
    """One country per line, so a change reads well in a diff."""
    head = countries.model_dump(mode="json", exclude={"countries"})
    lines = [
        json.dumps(c.model_dump(mode="json"), ensure_ascii=False, separators=(",", ":"))
        for c in countries.countries
    ]
    start = json.dumps(head, separators=(",", ":"))[:-1]
    return f'{start},"countries":[\n' + ",\n".join(lines) + "\n]}\n"
