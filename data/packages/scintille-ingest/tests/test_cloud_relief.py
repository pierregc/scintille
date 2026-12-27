import asyncio
import io
import multiprocessing
import os
import posixpath
from datetime import UTC, datetime, timedelta

import numpy as np
import obstore
from numpy.typing import NDArray
from obstore.store import MemoryStore
from PIL import Image
from pytest import MonkeyPatch
from scintille_ingest.clouds import composite, geos, pyramid, relief, tiles
from scintille_ingest.clouds.disk import Disk
from scintille_ingest.clouds.publish import ArchiveCloudManifest, CloudManifest, CloudPublisher
from scintille_ingest.clouds.storm_detail import Position, keys_under
from scintille_ingest.clouds.sun import cos_zenith
from scintille_ingest.runtime.live_feed import ObjectLiveStore

Array = NDArray[np.float32]
SLOT = datetime(2026, 12, 25, 21, tzinfo=UTC)
GOES_EAST = geos.View(-75.0, 35786023.0, "x")
SIDE = 200


def grid(lon: float = 0.0) -> tuple[NDArray[np.float64], NDArray[np.float64]]:
    """Latitudes and longitudes of a level 4 patch on the equator."""
    step = tiles.texel_degrees(4)
    at = (np.arange(SIDE) - SIDE / 2) * step
    lat, east = np.meshgrid(-at, lon + at, indexing="ij")
    return lat, east


def tower() -> tuple[Array, Array]:
    """A 12 km cloud 30 texels wide over clear ground."""
    opacity = np.zeros((SIDE, SIDE), np.float32)
    opacity[85:115, 85:115] = 1
    return np.where(opacity > 0, 12, 1).astype(np.float32), opacity


def test_a_tower_darkens_the_ground_away_from_the_sun_and_only_there() -> None:
    top, opacity = tower()
    lat, lon = grid()
    west = relief.computed_light(top, opacity, lat, relief.Sun.over(lat, lon, (0.0, -60.0)))
    assert west[100, 118] < 0.6 and west[100, 80] > 0.98
    east = relief.computed_light(top, opacity, lat, relief.Sun.over(lat, lon, (0.0, 60.0)))
    assert east[100, 80] < 0.6 and east[100, 118] > 0.98
    np.testing.assert_allclose(west[20:40, 20:40], 1, atol=1e-3)


def test_slopes_facing_the_sun_are_brighter() -> None:
    lat, lon = grid()
    ridge = 8 + 2 * np.exp(-(((np.arange(SIDE) - 100) / 6.0) ** 2))
    top = np.broadcast_to(ridge, (SIDE, SIDE)).astype(np.float32)
    light = relief.computed_light(
        top, np.ones_like(top), lat, relief.Sun.over(lat, lon, (0.0, -60.0))
    )
    assert light[100, 94] > 1.05 and light[100, 106] < 0.95


def test_the_night_has_no_shadows_but_keeps_high_points_lighter() -> None:
    top, opacity = tower()
    lat, lon = grid()
    night = relief.Sun.over(lat, lon, (0.0, 180.0))
    light = relief.computed_light(top, opacity, lat, night)
    np.testing.assert_allclose(light[opacity == 0], 1, atol=1e-3)
    bumpy = top + np.where((np.indices(top.shape).sum(axis=0) // 6) % 2, 1, 0).astype(np.float32)
    deck = relief.computed_light(bumpy, np.ones_like(opacity), lat, night)
    assert deck[90:110, 90:110].std() > 0.02


def photo(reflectance: Array, cos: float = 0.4) -> Array:
    """The photographed light of a dense deck."""
    opacity = np.ones_like(reflectance)
    cos_sun = np.full_like(reflectance, cos)
    level = relief.reference(reflectance, opacity, cos_sun)
    return relief.photographed_light(reflectance, level, opacity, cos_sun)


def test_billows_in_the_visible_survive_and_broad_differences_do_not() -> None:
    x = np.arange(SIDE, dtype=np.float32)
    billows = np.broadcast_to(0.3 + 0.05 * np.sin(x), (SIDE, SIDE)).astype(np.float32)
    light = photo(billows)
    assert light[100].max() > 1.0 > 0.8 > light[100].min()
    bright, dim = (
        photo(np.full((SIDE, SIDE), 0.32, np.float32)),
        photo(np.full((SIDE, SIDE), 0.2, np.float32)),
    )
    assert abs(float(bright[100, 100] - dim[100, 100])) < 0.12


def test_the_photograph_only_lights_clouds_it_sees_by_day() -> None:
    ones = np.ones((2, 2), np.float32)
    opacity = np.array([[1, 0], [1, 1]], np.float32)
    seen = np.array([[1, 1], [0, 1]], np.float32)
    cos_sun = np.array([[0.5, 0.5], [0.5, -0.2]], np.float32)
    light = relief.merge(ones, 0.5 * ones, seen, opacity, cos_sun)
    assert np.allclose(light, np.array([[0.5, 1], [1, 1]]))


def disk(value: float | Array, kind: str = "bt", size: int = 640) -> Disk:
    step = 0.3 / size
    grid = geos.Grid(-0.15 + step / 2, step, 0.15 - step / 2, -step, size, size)
    values = np.broadcast_to(np.asarray(value, np.float32), (size, size)).copy()
    return Disk("goes19", kind, GOES_EAST, grid, values, step * 35786)  # type: ignore[arg-type]


def inputs(**changes: object) -> pyramid.Inputs:
    infrared = disk(250.0)

    def skin_at(lat: NDArray[np.float64], lon: NDArray[np.float64]) -> Array:
        return np.full_like(lat, 300, dtype=np.float32)

    ripple = (0.4 + 0.1 * np.sin(np.arange(2560))).astype(np.float32)
    satellite = composite.Satellite(
        infrared,
        disk(ripple, "reflectance", ripple.size),
        composite.heights(infrared, composite.lapse(skin_at)),
    )
    skin = np.full((721, 1440), 300.0, np.float32)
    return pyramid.Inputs((satellite,), skin, (0.0, -100.0), **changes)  # type: ignore[arg-type]


def decoded(data: bytes) -> NDArray[np.float32]:
    stored = np.asarray(Image.open(io.BytesIO(data)).convert("L"), np.float32)
    return (stored / relief.NEUTRAL).astype(np.float32)


def test_every_tile_of_a_block_gets_its_relief_and_keeps_its_opacity() -> None:
    parent = tiles.Key(5, 15, 16)
    wanted = frozenset({tiles.Key(6, 2 * parent.y, 2 * parent.x)})
    plain = pyramid.block(inputs(storm_keys=wanted), 4, 3)
    lit = pyramid.block(inputs(storm_keys=wanted, relief=True), 4, 3)
    assert plain.tiles == lit.tiles and plain.storm.keys() == lit.storm.keys()
    assert not plain.relief
    for key, data in plain.storm.items():
        inside = slice(8, -8), slice(8, -8)
        assert abs(decoded(data)[inside] - decoded(lit.storm[key])[inside]).max() < 0.03
    assert set(lit.relief) == {*lit.tiles, *lit.storm}
    assert lit.relief_overview is not None and lit.relief_overview.shape == (640, 640)
    fine = decoded(lit.relief[parent])
    assert fine.shape == (644, 644) and fine.std() > 0.05


def test_levels_show_the_same_relief() -> None:
    block = pyramid.block(inputs(relief=True), 4, 3)
    fine, coarse = (
        decoded(block.relief[tiles.Key(5, 14, 18)]),
        decoded(block.relief[tiles.Key(4, 7, 9)]),
    )
    halved = fine[2:-2, 2:-2].reshape(320, 2, 320, 2).mean(axis=(1, 3))
    assert abs(halved - coarse[2:322, 2:322]).mean() < 0.03


def test_pack_puts_each_relief_right_after_its_opacity() -> None:
    a, b, s = tiles.Key(3, 1, 1), tiles.Key(5, 9, 30), tiles.Key(6, 2, 5)
    for heights in (None, {a: b"hh"}):
        for storm in (None, {s: b"storm"}):
            light = {a: b"la", b: b"lbb", **({s: b"ls"} if storm else {})}
            data = tiles.pack({a: b"aaaa", b: b"b"}, heights, storm, light)
            offset, length = tiles.relief_index(heights is not None, len(storm or {}))
            slots = tiles.storm_slots(storm or {})
            assert length == (tiles.INDEX_SLOTS + len(storm or {})) * 8
            assert tiles.unpack_relief(data, a, slots, offset) == b"la"
            assert tiles.unpack_relief(data, b, slots, offset) == b"lbb"
            assert tiles.unpack_relief(data, tiles.Key(4, 3, 3), slots, offset) is None
            assert b"aaaala" in data and b"blbb" in data
            if storm:
                assert tiles.unpack_relief(data, s, slots, offset) == b"ls"
                assert b"stormls" in data


def test_relief_is_listed_in_both_manifests_and_absent_by_default() -> None:
    store = MemoryStore()
    pub = CloudPublisher(
        ObjectLiveStore(store, "live/clouds/"), ObjectLiveStore(store, "archive/clouds/")
    )
    key = tiles.Key(4, 10, 10)
    storm = dict.fromkeys(sorted(keys_under([Position(10.0, 20.0, 5.0)], (6,)))[:1], b"s6")
    textures = {"2k": b"x", "4k": b"y"}
    light = {key: b"light", **dict.fromkeys(storm, b"l6")}
    asyncio.run(
        pub.publish(
            SLOT,
            "a",
            "gfs",
            textures,
            SLOT,
            {key: b"t"},
            {key: b"h"},
            "gfs",
            storm,
            None,
            light,
            {"2k": b"r2", "4k": b"r4"},
        )
    )
    later = SLOT + timedelta(hours=1)
    asyncio.run(pub.publish(later, "b", "gfs", textures, later, {key: b"t"}))

    def read(path: str) -> bytes:
        return obstore.get(store, path).bytes().to_bytes()

    live = CloudManifest.model_validate_json(read("live/clouds/manifest.json"))
    archive = ArchiveCloudManifest.model_validate_json(
        read("archive/clouds/manifests/2026-12-25.json")
    )
    for root, frames in (
        ("live/clouds", live.frames),
        ("archive/clouds/manifests", archive.frames),
    ):
        first, second = frames
        assert first.relief is not None and first.detail is not None
        texture = posixpath.normpath(posixpath.join(root, first.relief["4k"].path))
        assert read(texture) == b"r4"
        ref = first.detail.relief
        assert ref is not None and first.detail.storm is not None
        data = read(posixpath.normpath(posixpath.join(root, first.detail.path)))
        assert tiles.unpack_relief(data, key, "", ref.index_offset) == b"light"
        assert second.relief is None and second.detail is not None and second.detail.relief is None


def test_the_sun_stands_where_its_zenith_angle_says() -> None:
    lat, lon = grid(-60.0)
    sun = relief.Sun.over(lat, lon, (-23.4, -135.0))
    np.testing.assert_allclose(sun.up, cos_zenith(lat, lon, (-23.4, -135.0)))
    np.testing.assert_allclose(sun.east**2 + sun.north**2 + sun.up**2, 1, atol=1e-5)
    assert sun.east.max() < 0 and sun.north.max() < 0


def test_render_processes_drop_the_lean_memory_settings(monkeypatch: MonkeyPatch) -> None:
    monkeypatch.setenv("MALLOC_TRIM_THRESHOLD_", "131072")
    monkeypatch.setenv("MALLOC_ARENA_MAX", "2")
    context = multiprocessing.get_context("spawn")
    with context.Pool(1) as lean:
        assert lean.apply(os.getenv, ("MALLOC_TRIM_THRESHOLD_",)) == "131072"
    with pyramid._default_malloc():
        pool = context.Pool(1)
    with pool:
        assert pool.apply(os.getenv, ("MALLOC_TRIM_THRESHOLD_",)) is None
        assert pool.apply(os.getenv, ("MALLOC_ARENA_MAX",)) == "2"
    assert os.environ["MALLOC_TRIM_THRESHOLD_"] == "131072"
