"""Renders a composite frame: detail tiles per level, and the global textures of the contract."""

import io
import multiprocessing
import os
from collections.abc import Iterator
from concurrent.futures import ProcessPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, field
from functools import cached_property
from typing import NamedTuple

import numpy as np
from numpy.typing import NDArray
from PIL import Image

from . import composite, relief, tiles
from .disk import bilinear
from .gmgsi import Mosaic
from .profile import HeightTable, lapse_heights
from .sun import cos_zenith
from .texture import FADE_LATITUDES, OPACITY_KELVIN, TIERS, WEBP_QUALITY, smoothstep
from .tiles import BORDER, TILE, Key

Array = NDArray[np.float32]
STRIP = 256
FINE_SHARE = 0.25
"""A level 5 tile is rendered where at least this share of its area has about 1 km sources."""
STORM_SCALE = 1 << (tiles.STORM_LEVEL - tiles.FINE_LEVEL)
"""Storm level texels across a level 5 texel."""
LEAN_MALLOC = ("MALLOC_MMAP_THRESHOLD_", "MALLOC_TRIM_THRESHOLD_")


@dataclass(frozen=True)
class Inputs:
    satellites: tuple[composite.Satellite, ...]
    skin: Array
    """GFS skin temperature, 0.25°, rows from 90° N, columns from 0° E."""
    subsolar: tuple[float, float]
    fallback: Mosaic | None = None
    """Coarser global mosaic for what no disk sees well."""
    profile: HeightTable | None = None
    """Cloud-top heights from the GFS temperature profile; without it, from the skin."""
    storm_keys: frozenset[Key] = frozenset()
    """Storm level tiles to render where their level 5 parent is (ADR 0037)."""
    relief: bool = False
    """Also render the relief light of every tile (ADR 0044)."""

    @cached_property
    def _skin_wrapped(self) -> Array:
        return np.ascontiguousarray(np.concatenate([self.skin, self.skin[:, :1]], axis=1))

    @cached_property
    def _fallback_wrapped(self) -> Array | None:
        if self.fallback is None:
            return None
        bt = self.fallback.bt
        return np.ascontiguousarray(np.concatenate([bt, bt[:, :1]], axis=1))

    def skin_at(self, lat: NDArray[np.float64], lon: NDArray[np.float64]) -> Array:
        rows = np.clip((90 - lat) / 0.25, 0, self.skin.shape[0] - 1)
        cols = np.mod(lon, 360) / 0.25
        return bilinear(self._skin_wrapped, rows, cols)

    def top_at(self, bt: Array, lat: NDArray[np.float64], lon: NDArray[np.float64]) -> Array:
        if self.profile is not None:
            return self.profile.at(bt, lat, lon)
        return lapse_heights(bt, self.skin_at(lat, lon))

    def fallback_bt_at(self, lat: NDArray[np.float64], lon: NDArray[np.float64]) -> Array | None:
        mosaic, wrapped = self.fallback, self._fallback_wrapped
        if mosaic is None or wrapped is None:
            return None
        rows = np.interp(-lat, -mosaic.lat, np.arange(mosaic.lat.size, dtype=np.float64))
        step = (mosaic.lon[-1] - mosaic.lon[0]) / (mosaic.lon.size - 1)
        cols = np.mod((lon - mosaic.lon[0]) / step, mosaic.lon.size)
        bt = bilinear(wrapped, rows, cols)
        bt[(lat > mosaic.lat.max()) | (lat < mosaic.lat.min())] = np.nan
        return bt


class Area(NamedTuple):
    opacity: Array
    fine: Array
    """0 to 1: share of the opacity carried by sources of about 1 km."""
    height: Array | None
    """Cloud-top height (km)."""
    reflectance: Array | None
    """Of the visible channels; NaN where none sees the texel."""


def area(
    inputs: Inputs,
    lat: NDArray[np.float64],
    lon: NDArray[np.float64],
    visible: bool,
    tops: bool = False,
    native: bool = False,
) -> Area:
    """The blended frame on the grid of `lat` by `lon`, heights only with `tops`. Without
    `visible`, infrared only; with `native`, the visible at its native resolution."""
    opacity = np.empty((lat.size, lon.size), np.float32)
    fine = np.empty_like(opacity)
    height = np.empty_like(opacity) if tops else None
    reflectance = np.empty_like(opacity) if visible else None
    satellites = (
        inputs.satellites
        if visible
        else tuple(composite.Satellite(s.infrared, None, s.heights) for s in inputs.satellites)
    )
    step = lat.size if visible else STRIP
    for start in range(0, lat.size, step):
        la, lo = np.meshgrid(lat[start : start + step], lon, indexing="ij")
        fields = composite.blend(la, lo, satellites, native)
        cos_sun = cos_zenith(la[:, :1], lo[:1], inputs.subsolar)
        skin = inputs.skin_at(la, lo)
        # Most of the globe is seen well by some disk: the fallback is only sampled where needed.
        partial = np.any(fields.coverage < 1)
        fallback_bt = inputs.fallback_bt_at(la, lo) if partial else None
        fallback = (
            np.nan_to_num(smoothstep(*OPACITY_KELVIN, skin - fallback_bt), nan=0.0)
            if fallback_bt is not None
            else None
        )
        value, share = composite.opacity(
            fields, skin, cos_sun, fallback, STORM_SCALE if native else 1
        )
        if not visible:
            daylight = smoothstep(*composite.DAY, cos_sun) * fields.coverage
            share = np.maximum(share, daylight)
        value *= smoothstep(FADE_LATITUDES[1], FADE_LATITUDES[0], np.abs(la))
        opacity[start : start + step] = value
        fine[start : start + step] = share
        if reflectance is not None:
            reflectance[start : start + step] = fields.reflectance
        if height is not None:
            bt = fields.bt
            if fallback_bt is not None:
                bt = np.where(np.isfinite(bt), bt, fallback_bt)
            height[start : start + step] = inputs.top_at(bt, la, lo)
    return Area(opacity, fine, height, reflectance)


@dataclass
class Block:
    """The tiles of one level 3 tile and everything under it."""

    tiles: dict[Key, bytes] = field(default_factory=dict)
    heights: dict[Key, bytes] = field(default_factory=dict)
    """Cloud-top height tiles of levels 3 and 4 (ADR 0028)."""
    overview: NDArray[np.uint8] | None = None
    """The level 3 tile without its border, for the global textures."""
    storm: dict[Key, bytes] = field(default_factory=dict)
    """Storm level tiles (ADR 0037)."""
    relief: dict[Key, bytes] = field(default_factory=dict)
    """Relief light of every tile above (ADR 0044)."""
    relief_overview: NDArray[np.uint8] | None = None


def block(inputs: Inputs, x3: int, y3: int) -> Block:
    """Levels 4 and 3 from infrared at about 2 km, then level 5 where finer sources exist."""
    out = Block()
    margin4 = relief.MARGIN if inputs.relief else 2 * BORDER
    lat4, lon4 = tiles.centers(4, 2 * x3, 2 * y3, margin4, count=2)
    op4, fine4, h4, _ = area(inputs, lat4, lon4, visible=False, tops=True)
    assert h4 is not None
    h4 = composite.fill_tops(h4, op4)
    lit = BlockLight(inputs, x3, y3, op4, h4) if inputs.relief else None
    for dy in range(2):
        for dx in range(2):
            top, left = margin4 - BORDER + dy * TILE, margin4 - BORDER + dx * TILE
            if tiles.in_band(4, 2 * y3 + dy):
                key = Key(4, 2 * y3 + dy, 2 * x3 + dx)
                crop = np.s_[top : top + TILE + 2 * BORDER, left : left + TILE + 2 * BORDER]
                out.tiles[key] = tiles.encode(op4[crop])
                out.heights[key] = tiles.encode_height(h4[crop])
    around3 = _margin(margin4, 2 * BORDER)
    op3 = _half(op4[around3])
    weight = op4[around3] + 0.02
    h3 = _half(h4[around3] * weight) / _half(weight)
    out.tiles[Key(3, y3, x3)] = tiles.encode(op3)
    out.heights[Key(3, y3, x3)] = tiles.encode_height(h3)
    out.overview = (np.clip(op3[BORDER:-BORDER, BORDER:-BORDER], 0, 1) * 255 + 0.5).astype(np.uint8)
    quarter = TILE // 2
    for dy in range(4):
        for dx in range(4):
            share = fine4[
                margin4 + dy * quarter : margin4 + (dy + 1) * quarter,
                margin4 + dx * quarter : margin4 + (dx + 1) * quarter,
            ]
            if not tiles.in_band(5, 4 * y3 + dy) or share.mean() < FINE_SHARE:
                continue
            x5, y5 = 4 * x3 + dx, 4 * y3 + dy
            photo = lit is not None and lit.level is not None
            margin5 = LIGHT_MARGIN if photo else BORDER + 2
            lat5, lon5 = tiles.centers(5, x5, y5, margin5)
            seen5 = area(inputs, lat5, lon5, visible=True)
            out.tiles[Key(5, y5, x5)] = tiles.encode(seen5.opacity[_margin(margin5, BORDER)])
            if lit:
                light5 = lit.photographed(Key(5, y5, x5), seen5, margin5)
                out.relief[Key(5, y5, x5)] = relief.encode(light5[_margin(margin5, BORDER)])
                if photo:
                    lit.refine(dx, dy, light5)
            for key in storm_children(inputs.storm_keys, x5, y5):
                margin6 = STORM_SCALE * relief.EDGE_REACH + BORDER if photo else BORDER + 2
                lat6, lon6 = tiles.centers(key.z, key.x, key.y, margin6)
                seen6 = area(inputs, lat6, lon6, visible=True, native=True)
                out.storm[key] = tiles.encode(seen6.opacity[_margin(margin6, BORDER)])
                if lit:
                    light6 = lit.photographed(key, seen6, margin6)
                    out.relief[key] = relief.encode(light6[_margin(margin6, BORDER)])
    if lit:
        for key in [k for k in out.tiles if k.z == 4]:
            top, left = (key.y - 2 * y3) * TILE, (key.x - 2 * x3) * TILE
            out.relief[key] = relief.encode(
                lit.light[_margin(margin4, BORDER)][
                    top : top + TILE + 2 * BORDER, left : left + TILE + 2 * BORDER
                ]
            )
        light3 = _half(lit.light[around3])
        out.relief[Key(3, y3, x3)] = relief.encode(light3)
        out.relief_overview = relief.quantized(light3[BORDER:-BORDER, BORDER:-BORDER])
    return out


LIGHT_MARGIN = relief.EDGE_REACH + 4 * BORDER
"""Level 5 texels around a tile, so its light also covers the borders of levels 4 and 3."""


class BlockLight:
    """The relief light of a block: computed on its level 4 grid, then photographed under each
    finer tile, and brought back down so every level shows the same relief."""

    def __init__(self, inputs: Inputs, x3: int, y3: int, opacity: Array, top: Array) -> None:
        self.inputs = inputs
        self.x4, self.y4 = 2 * x3, 2 * y3
        margin = relief.MARGIN
        lats, lons = tiles.centers(4, self.x4, self.y4, margin, count=2)
        lat, lon = lats[:, None], lons[None]
        sun = relief.Sun.over(lat, lon, inputs.subsolar)
        self.computed = relief.computed_light(top, opacity, lat, sun)
        self.light = self.computed.copy()
        self.level: Array | None = None
        """What a cloud is expected to show; None where the sun is too low to photograph any."""
        if not (sun.up > relief.PHOTO_SUN[0]).any():
            return
        step = relief.REFERENCE_STEP
        coarse = np.s_[step // 2 :: step, step // 2 :: step]
        grid = np.meshgrid(lats[coarse[0]], lons[coarse[1]], indexing="ij")
        fields = composite.blend(*grid, inputs.satellites)
        self.level = relief.reference(fields.reflectance, opacity[coarse], sun.up[coarse])

    def photographed(self, key: Key, seen: Area, margin: int) -> Array:
        """The light of a finer tile and `margin` texels around it."""
        scale = 1 << (key.z - 4)
        index = (np.arange(TILE + 2 * margin) - margin + 0.5) / scale + relief.MARGIN
        rows, cols = np.meshgrid(
            index + (key.y / scale - self.y4) * TILE,
            index + (key.x / scale - self.x4) * TILE,
            indexing="ij",
        )
        computed = bilinear(self.computed, rows - 0.5, cols - 0.5)
        if self.level is None:
            return computed
        assert seen.reflectance is not None
        lat, lon = tiles.centers(key.z, key.x, key.y, margin)
        cos_sun = cos_zenith(lat[:, None], lon[None], self.inputs.subsolar)
        step = relief.REFERENCE_STEP
        level = bilinear(self.level, rows / step - 0.5, cols / step - 0.5)
        photo = relief.photographed_light(
            seen.reflectance, level, seen.opacity, cos_sun, STORM_SCALE ** (key.z - 5)
        )
        return relief.merge(computed, photo, np.isfinite(seen.reflectance), seen.opacity, cos_sun)

    def refine(self, dx: int, dy: int, light5: Array) -> None:
        """Replaces the computed light under level 5 tile (`dx`, `dy`) of the block."""
        reach = 2 * BORDER
        part = _half(light5[_margin(LIGHT_MARGIN, 2 * reach)])
        top = relief.MARGIN - reach + dy * TILE // 2
        left = relief.MARGIN - reach + dx * TILE // 2
        self.light[top : top + part.shape[0], left : left + part.shape[1]] = part


def _margin(have: int, keep: int) -> tuple[slice, slice]:
    """Cuts a margin of `have` texels down to `keep`."""
    cut = slice(have - keep, keep - have or None)
    return cut, cut


def storm_children(wanted: frozenset[Key], x5: int, y5: int) -> list[Key]:
    """The wanted storm level tiles under a level 5 tile."""
    return [
        k
        for dy in range(STORM_SCALE)
        for dx in range(STORM_SCALE)
        if (k := Key(tiles.STORM_LEVEL, y5 * STORM_SCALE + dy, x5 * STORM_SCALE + dx)) in wanted
    ]


def _half(values: Array) -> Array:
    """Means of 2 by 2 blocks."""
    out: Array = values.reshape(values.shape[0] // 2, 2, values.shape[1] // 2, 2).mean(axis=(1, 3))
    return out


_inputs: Inputs | None = None


def _init(inputs: Inputs) -> None:
    global _inputs
    _inputs = inputs


def _block(xy: tuple[int, int]) -> tuple[tuple[int, int], Block]:
    assert _inputs is not None
    return xy, block(_inputs, *xy)


@contextmanager
def _default_malloc() -> Iterator[None]:
    """Processes started here drop the lean memory settings of the service: giving every large array
    back to the system took nearly half of the render."""
    kept = {k: os.environ.pop(k) for k in LEAN_MALLOC if k in os.environ}
    try:
        yield
    finally:
        os.environ.update(kept)


def blocks(inputs: Inputs, workers: int = 1) -> Iterator[tuple[tuple[int, int], Block]]:
    """Every level 3 block in the latitude band; `workers` processes share the mapped disks."""
    todo = [(k.x, k.y) for k in tiles.band_keys(3)]
    if workers <= 1:
        for xy in todo:
            yield xy, block(inputs, *xy)
        return
    context = multiprocessing.get_context("spawn")
    with ProcessPoolExecutor(workers, context, initializer=_init, initargs=(inputs,)) as pool:
        with _default_malloc():
            done = pool.map(_block, todo)
        yield from done


@dataclass
class Rendered:
    tiles: dict[Key, bytes]
    textures: dict[str, bytes]
    """Global WebP per tier, as published by the infrared mosaic before."""
    heights: dict[Key, bytes] = field(default_factory=dict)
    storm: dict[Key, bytes] = field(default_factory=dict)
    relief: dict[Key, bytes] = field(default_factory=dict)
    relief_textures: dict[str, bytes] = field(default_factory=dict)


def frame(inputs: Inputs, workers: int = 1) -> Rendered:
    mosaic = np.zeros((tiles.rows(3) * TILE, tiles.columns(3) * TILE), np.uint8)
    all_tiles: dict[Key, bytes] = {}
    all_heights: dict[Key, bytes] = {}
    all_storm: dict[Key, bytes] = {}
    all_relief: dict[Key, bytes] = {}
    light = np.full_like(mosaic, relief.NEUTRAL) if inputs.relief else None
    for (x3, y3), result in blocks(inputs, workers):
        all_tiles.update(result.tiles)
        all_heights.update(result.heights)
        all_storm.update(result.storm)
        all_relief.update(result.relief)
        assert result.overview is not None
        here = np.s_[y3 * TILE : (y3 + 1) * TILE, x3 * TILE : (x3 + 1) * TILE]
        mosaic[here] = result.overview
        if light is not None and result.relief_overview is not None:
            light[here] = result.relief_overview
    return Rendered(
        all_tiles,
        global_textures(mosaic),
        all_heights,
        all_storm,
        all_relief,
        global_textures(light, relief.WEBP_QUALITY) if light is not None else {},
    )


def global_textures(mosaic: NDArray[np.uint8], quality: int = WEBP_QUALITY) -> dict[str, bytes]:
    image = Image.fromarray(mosaic, "L")
    out = {}
    for tier, width in TIERS.items():
        buffer = io.BytesIO()
        image.resize((width, width // 2), Image.Resampling.LANCZOS).save(
            buffer, "WEBP", quality=quality, method=6
        )
        out[tier] = buffer.getvalue()
    return out
