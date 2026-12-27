"""Relief of the clouds as one brightness plane, computed once per frame (ADR 0044): by day the
light the visible channels photographed, elsewhere a light computed on the infrared tops, and the
shadows of the clouds on clear ground."""

import io
import math
from dataclasses import dataclass

import numpy as np
from numpy.typing import NDArray
from PIL import Image

from .sun import cos_zenith
from .texture import smoothstep

Array = NDArray[np.float32]

NEUTRAL = 128
"""Stored value of an unchanged brightness: 0 to 255 maps onto 0 to about 2 times the light."""
WEBP_QUALITY = 60
MARGIN = 64
"""Level 4 texels around a block: the longest shadow kept, and the spread of the mean brightness."""

PHOTO_SUN = (math.cos(math.radians(86)), math.cos(math.radians(77)))
"""The photographed light fades in between these sun zenith cosines."""
CLOUD = (0.2, 0.65)
"""Opacity over which a texel stops being ground in a shadow and becomes lit cloud."""
REFERENCE_STEP = 2
"""Level 4 texels per texel of the reference grid (4 km)."""
REFERENCE_SIGMA = 10.0
"""Width of the mean brightness around, in texels of that grid (40 km)."""
FLATTEN = 0.8
"""Share of the brightness differences wider than that which is taken out."""
THIN_SIGMA = 2.0
THIN = 0.75
"""Clouds dark over 8 km are thin, not shaded: share of that darkness which is taken out."""
PHOTO_LEVEL = 0.9
"""Brightness given to a dense cloud as bright as its surroundings."""
PHOTO_LIMITS = (0.3, 1.7)
SHADE_KNEE = 0.2
"""Darkening kept as photographed; beyond it a high sun or a thin edge means a see-through cloud,
not a shadow, so the rest is held back."""
EDGE_SIGMA = 3.0
"""Level 5 texels."""
EDGE_REACH = 8

SLOPE_GAIN = 3.6
"""The computed light draws slopes this many times steeper, as the relief light of ADR 0034."""
SUN_CAP = 0.71
SUN_FLOOR = 0.14
"""Sines of the highest and lowest sun of the computed light (45° and 8°)."""
SHADE_STRENGTH = 0.7
NIGHT = (-0.17, 0.0)
"""Between these sun zenith cosines the computed light turns from sunlight to open sky."""
STEPS_KM = (2.5, 5, 8, 11.5, 15.5, 20, 26, 33, 42, 54, 70, 90)
SHADOW_ON_TOPS = 0.55
SHADOW_ON_GROUND = 0.6
COARSE = 4
"""Wide blurs run on a grid this many times coarser."""


@dataclass(frozen=True)
class Sun:
    """East, north and up components of the direction of the sun over a grid."""

    east: Array
    north: Array
    up: Array

    @classmethod
    def over(
        cls,
        lat: NDArray[np.float64],
        lon: NDArray[np.float64],
        subsolar: tuple[float, float],
    ) -> "Sun":
        phi, lam = np.radians(lat), np.radians(lon - subsolar[1])
        s = math.radians(subsolar[0])
        east = -math.cos(s) * np.sin(lam)
        north = math.sin(s) * np.cos(phi) - math.cos(s) * np.sin(phi) * np.cos(lam)
        return cls(
            east.astype(np.float32), north.astype(np.float32), cos_zenith(lat, lon, subsolar)
        )


def computed_light(top: Array, opacity: Array, lat: NDArray[np.float64], sun: Sun) -> Array:
    """Brightness of the tops from their measured height: slopes and shadows under the sun, high
    points over hollows at night; on clear ground, the share of sunlight that reaches it."""
    cloud = smoothstep(*CLOUD, opacity)
    dense = smoothstep(0.4, 0.8, opacity)
    if not cloud.any():
        return np.ones_like(top)
    shape = _spread(top, dense, 1.3)
    day = smoothstep(*NIGHT, sun.up)
    shaded, by_day, by_night = np.zeros_like(top), np.ones_like(top), np.ones_like(top)
    if day.any():
        by_day, shaded = _sunlit(top, shape, opacity, cloud, lat, sun)
    if day.min() < 1:
        by_night += np.clip((shape - _spread(top, dense, 7.0)) * 0.14, -0.3, 0.3)
    tops = by_night + (by_day * (1 - SHADOW_ON_TOPS * shaded) - by_night) * day
    tops = 1 + (tops - 1) * dense
    ground = 1 - SHADOW_ON_GROUND * shaded * day
    out: Array = (ground + (tops - ground) * cloud).astype(np.float32)
    return out


def _sunlit(
    top: Array, shape: Array, opacity: Array, cloud: Array, lat: NDArray[np.float64], sun: Sun
) -> tuple[Array, Array]:
    """Brightness of the slopes under the sun, and how much other clouds hide it."""
    texel_km = _texel_km(lat)
    km_x = np.maximum(texel_km * np.cos(np.radians(lat)), 0.3 * texel_km).astype(np.float32)
    side = np.hypot(sun.east, sun.north)
    to_east = (sun.east / np.maximum(side, 1e-3)).astype(np.float32)
    to_north = (sun.north / np.maximum(side, 1e-3)).astype(np.float32)
    gy, gx = np.gradient(shape)
    slope = np.stack([gx / km_x, -gy / texel_km]).astype(np.float32) * SLOPE_GAIN
    slope /= np.maximum(1, np.hypot(slope[0], slope[1]))
    lift = np.clip(sun.up, SUN_FLOOR, SUN_CAP)
    level = np.sqrt(1 - lift * lift)
    facing = lift - (slope[0] * to_east + slope[1] * to_north) * level
    facing /= np.sqrt(1 + slope[0] ** 2 + slope[1] ** 2)
    hill = (np.maximum(facing, 0) + 0.3) / (lift + 0.3)
    bright: Array = 1 + (hill - 1) * SHADE_STRENGTH * smoothstep(0.03, 0.15, side)
    return bright, _shade(top, opacity, cloud, texel_km, km_x, to_east, to_north, lift, level)


def _shade(
    top: Array,
    opacity: Array,
    cloud: Array,
    texel_km: float,
    km_x: Array,
    to_east: Array,
    to_north: Array,
    lift: Array,
    level: Array,
) -> Array:
    """How much other clouds hide the sun, 0 to 1, walking toward it over each texel."""
    rows, cols = top.shape
    row = np.arange(rows, dtype=np.float32)[:, None]
    col = np.arange(cols, dtype=np.float32)[None, :]
    start = top * cloud
    rise = lift / level
    base = np.maximum(top - _thickness(top, opacity), 0)
    hidden = np.zeros_like(top)
    for km in STEPS_KM:
        r = np.clip(row - to_north * (km / texel_km) + 0.5, 0, rows - 1).astype(np.int32)
        c = np.clip(col + to_east * (km / km_x) + 0.5, 0, cols - 1).astype(np.int32)
        at = r * cols + c
        height = start + rise * km
        other = np.take(top, at)
        inside = np.clip((other - height) / 0.8, 0, 1)
        inside *= np.clip((height - np.take(base, at)) / 0.8 + 1, 0, 1)
        np.maximum(hidden, inside * np.take(opacity, at), out=hidden)
    return _blur(hidden, 0.8)


def _thickness(top: Array, opacity: Array) -> Array:
    """The assumed columns of ADR 0028: thin sheets, anvils, and cores down to 1.5 km."""
    core = smoothstep(0.55, 0.85, _blur(opacity, 8.0)) * smoothstep(6.0, 10.0, top)
    sheet = 1.0 + 1.5 * smoothstep(3.0, 6.0, top) * smoothstep(0.6, 0.85, opacity)
    out: Array = sheet + (np.maximum(top - 1.5, 0.5) - sheet) * core
    return out


def reference(reflectance: Array, opacity: Array, cos_sun: Array) -> Array:
    """Brightness expected of a cloud at each texel of a coarse grid, from those around."""
    seen = np.isfinite(reflectance)
    weight = np.where(seen, smoothstep(0.5, 0.9, opacity), 0).astype(np.float32) + 1e-3
    bright = np.where(seen, _normalized(np.nan_to_num(reflectance), cos_sun), 0.75)
    mean = _spread(bright.astype(np.float32), weight, REFERENCE_SIGMA)
    level = np.maximum(mean, 0.2) ** FLATTEN * 0.75 ** (1 - FLATTEN)
    near = _spread(bright.astype(np.float32), weight, THIN_SIGMA) / level
    out: Array = level * np.clip(near, 0.2, 1) ** THIN
    return out


def photographed_light(
    reflectance: Array, level: Array, opacity: Array, cos_sun: Array, scale: int = 1
) -> Array:
    """Brightness of the clouds as the visible channel saw them, against `reference`; `scale`
    texels span one of level 5."""
    bright = _normalized(np.nan_to_num(reflectance), cos_sun)
    light = np.clip(bright / level * PHOTO_LEVEL, *PHOTO_LIMITS)
    dense = smoothstep(0.7, 0.98, _blur(opacity, EDGE_SIGMA * scale))
    kept = dense * (1 - 0.65 * smoothstep(0.35, 0.75, cos_sun))
    deep = np.maximum(1 - light - SHADE_KNEE, 0)
    out: Array = (light + deep * (1 - kept)).astype(np.float32)
    return out


def merge(computed: Array, photo: Array, seen: Array, opacity: Array, cos_sun: Array) -> Array:
    """The photographed light on sunlit clouds, the computed one on the rest and on the ground."""
    share = smoothstep(*PHOTO_SUN, cos_sun) * smoothstep(*CLOUD, opacity) * seen
    out: Array = computed + (photo - computed) * share
    return out


def quantized(light: Array) -> NDArray[np.uint8]:
    return (np.clip(light * NEUTRAL, 0, 255) + 0.5).astype(np.uint8)


def encode(light: Array) -> bytes:
    buffer = io.BytesIO()
    Image.fromarray(quantized(light), "L").save(buffer, "WEBP", quality=WEBP_QUALITY, method=4)
    return buffer.getvalue()


def _normalized(reflectance: Array, cos_sun: Array) -> Array:
    out: Array = (reflectance / np.maximum(cos_sun, PHOTO_SUN[0])).astype(np.float32)
    return out


def _texel_km(lat: NDArray[np.float64]) -> float:
    # In the middle: latitudes stop at the poles.
    row = lat.shape[0] // 2
    return float(lat[row - 1, 0] - lat[row, 0]) * math.pi / 180 * 6371


def _spread(values: Array, weight: Array, sigma: float) -> Array:
    """Weighted Gaussian mean, falling back to `values` far from any weight."""
    total = _blur(weight, sigma)
    out: Array = (_blur(values * weight, sigma) + values * 1e-3) / (total + 1e-3)
    return out


def _blur(values: Array, sigma: float) -> Array:
    """Gaussian blur along both axes, edges repeated; wide ones on a coarser grid."""
    rows, cols = values.shape
    if sigma >= 2 * COARSE and rows % COARSE == 0 and cols % COARSE == 0:
        blocks = values.reshape(rows // COARSE, COARSE, cols // COARSE, COARSE)
        small = _blur(blocks.mean(axis=(1, 3)), sigma / COARSE)
        return _enlarged(_enlarged(small).T).T
    radius = max(1, math.ceil(2.6 * sigma))
    x = np.arange(-radius, radius + 1, dtype=np.float32)
    kernel = np.exp(-0.5 * (x / sigma) ** 2)
    kernel /= kernel.sum()
    padded = np.pad(values, radius, mode="edge")
    down = np.zeros((rows, padded.shape[1]), np.float32)
    for i, k in enumerate(kernel):
        down += k * padded[i : i + rows]
    out = np.zeros(values.shape, np.float32)
    for i, k in enumerate(kernel):
        out += k * down[:, i : i + cols]
    return out


def _enlarged(values: Array) -> Array:
    """`COARSE` times the rows, linear in between."""
    at = np.clip((np.arange(len(values) * COARSE) + 0.5) / COARSE - 0.5, 0, len(values) - 1)
    low = at.astype(np.int32)
    part = (at - low).astype(np.float32)[:, None]
    out: Array = values[low] * (1 - part) + values[np.minimum(low + 1, len(values) - 1)] * part
    return out
