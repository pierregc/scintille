"""Places of 15,000 people or more, and the main city around each point."""

from dataclasses import dataclass
from functools import cache

import numpy as np
import polars as pl
import shapely
from scipy.spatial import cKDTree  # type: ignore[import-untyped]

from .geocoding import EARTH_RADIUS_KM, Borders, _features, _read, _unit

#: A flash this close is over the city, as someone living there sees or hears it.
NEAR_KM = 25.0
WIDE_KM = 50.0
MAIN_POPULATION = 50_000
#: How far off the drawn coast of its territory a city may lie.
COAST_DEG = 0.5

COUNTRIES = "countries.geojson.gz"


def chord(km: float) -> float:
    """Straight distance between two points of the unit sphere this far apart on the ground."""
    return float(2 * np.sin(km / 2 / EARTH_RADIUS_KM))


@dataclass(frozen=True)
class Cities:
    ids: np.ndarray
    """GeoNames ids, in increasing order."""
    names: np.ndarray
    lat: np.ndarray
    lon: np.ndarray
    population: np.ndarray
    zones: np.ndarray
    codes: np.ndarray
    """ISO code of the country of each city."""
    tree: cKDTree

    @classmethod
    @cache
    def load(cls) -> "Cities":
        df = (
            pl.read_csv(_read("places.tsv.gz"), separator="\t", quote_char=None)
            .drop_nulls("id")
            .sort("id")
        )
        lat, lon = df["lat"].to_numpy(), df["lon"].to_numpy()
        by_name = {f["properties"]["name"]: f["properties"]["code"] for f in _features(COUNTRIES)}
        codes = np.array([by_name.get(name) for name in df["country"]], dtype=object)
        # Overseas France shares the name of France.
        borders = Borders.load()
        apart = np.flatnonzero(~np.isin(borders.codes, list(filter(None, by_name.values()))))
        french = np.flatnonzero(codes == "FR")
        city, territory = shapely.STRtree(borders.shapes[apart]).query_nearest(
            np.asarray(shapely.points(lon[french], lat[french])), max_distance=COAST_DEG
        )
        codes[french[city]] = borders.codes[apart[territory]]
        return cls(
            ids=df["id"].to_numpy(),
            names=df["name"].to_numpy(),
            lat=lat,
            lon=lon,
            population=df["population"].to_numpy(),
            zones=df["timezone"].to_numpy(),
            codes=codes,
            tree=cKDTree(_unit(lat, lon)),
        )

    def country_zones(self) -> dict[str, str]:
        """Time zone of the largest city of each country, of the nearest city if it has none."""
        borders = Borders.load()
        middles = shapely.get_coordinates([s.representative_point() for s in borders.shapes])
        _, nearest = self.tree.query(_unit(middles[:, 1], middles[:, 0]))
        order = np.argsort(self.population, kind="stable")
        zones = dict(zip(borders.codes.tolist(), self.zones[nearest].tolist(), strict=True))
        zones |= dict(zip(self.codes[order].tolist(), self.zones[order].tolist(), strict=True))
        return zones

    def main(self) -> np.ndarray:
        """Index of the large cities, without those near a larger one of their country."""
        large = np.flatnonzero(self.population >= MAIN_POPULATION)
        order = large[np.argsort(-self.population[large], kind="stable")]
        around = self.tree.query_ball_point(self.tree.data[order], chord(NEAR_KM))
        kept: list[int] = []
        taken = np.zeros(len(self.ids), dtype=bool)
        for i, near in zip(order.tolist(), around, strict=True):
            if not taken[i]:
                kept.append(i)
                reach = np.array(near)
                taken[reach[self.codes[reach] == self.codes[i]]] = True
        return np.sort(np.array(kept))
