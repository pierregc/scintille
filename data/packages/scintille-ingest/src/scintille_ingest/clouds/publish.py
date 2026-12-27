"""Cloud frames on R2: immutable textures per tier under `live/clouds/`, a short-lived manifest,
and the same textures under `archive/clouds/` for replay."""

import hashlib
import json
import logging
import re
from collections.abc import Mapping
from datetime import UTC, date, datetime, timedelta

from pydantic import AwareDatetime, BaseModel, Field, model_validator
from scintille_contract.cloud_archive import (
    ARCHIVE_COLD_TOPS_PATTERN,
    ARCHIVE_DETAIL_PATTERN,
    ARCHIVE_RELIEF_PATTERN,
    ARCHIVE_SCHEMA_VERSION,
    ARCHIVE_TEXTURE_PATTERN,
    CLOUD_TIERS,
    MAX_ARCHIVE_FRAMES,
    MAX_CLOUD_FRAME_BYTES,
    MAX_COLD_TOPS_BYTES,
)

from scintille_ingest.runtime.live_feed import LiveStore

from . import cold_tops, tiles
from .storm_detail import Position, StormTracks, keys_under
from .texture import TIERS

log = logging.getLogger("scintille_ingest.clouds")

ATTRIBUTION = "Clouds: NOAA NESDIS GMGSI (contains EUMETSAT Meteosat and JMA Himawari data)"
WINDOW = timedelta(hours=6)
ARCHIVE_RETENTION = timedelta(days=30)
DETAIL_RETENTION = timedelta(days=1)
"""Detail packs are the bulk of the archive; older replays keep the global textures, and the tiles
under the day's strongest storms."""
STORM_GRACE = timedelta(hours=6)
"""How long an expired pack waits for an unreadable storm catalog before it goes whole."""
TEXTURE_HEADERS = {
    "Content-Type": "image/webp",
    "Cache-Control": "public, max-age=31536000, immutable",
}
MANIFEST_HEADERS = {"Content-Type": "application/json", "Cache-Control": "public, max-age=60"}
COLD_TOPS_HEADERS = {
    "Content-Type": "application/json",
    "Cache-Control": "public, max-age=31536000, immutable",
}
PACK_HEADERS = {
    "Content-Type": "application/octet-stream",
    "Cache-Control": "public, max-age=31536000, immutable",
}


class CloudTexture(BaseModel):
    path: str
    """Relative to the manifest; opaque."""
    width: int
    height: int
    size_bytes: int = Field(strict=True, ge=1, le=MAX_CLOUD_FRAME_BYTES)


class CloudHeights(BaseModel):
    """Cloud-top height tiles in the same pack, after the opacity index (ADR 0028)."""

    levels: list[int]
    max_km: float
    """Grayscale 0 to 255 maps onto 0 to `max_km` above sea level."""
    index_offset: int = Field(strict=True, ge=0)
    index_bytes: int = Field(strict=True, ge=0)
    """Same form as the opacity index, one pair per possible tile of `levels`."""
    reference: str
    """Temperature profile the heights come from, or the lapse rate fallback."""


class CloudStormDetail(BaseModel):
    """Tiles of the storm level in the same pack, after the other indexes (ADR 0037)."""

    level: int
    slots: str
    """Tiles present: base64 of ascending little-endian uint16 slots, row-major from the
    north-west."""
    index_offset: int = Field(strict=True, ge=0)
    index_bytes: int = Field(strict=True, ge=0)
    """One (offset, length) pair per slot, in the same order."""


class CloudRelief(BaseModel):
    """Relief light of every tile of the same pack, each right after its opacity (ADR 0044)."""

    index_offset: int = Field(strict=True, ge=0)
    index_bytes: int = Field(strict=True, ge=0)
    """One (offset, length) pair per possible opacity tile, then one per storm level tile."""


class CloudDetail(BaseModel):
    """Finer tiles of the same frame, for close views (ADR 0023)."""

    path: str
    """Relative to the manifest: one object with an index, then the tiles (`tiles.pack`)."""
    tile_size: int
    border: int
    """Texels each tile repeats from its neighbours on every side."""
    levels: list[int]
    """Every level but the finest has all its tiles within ±`max_latitude`."""
    max_latitude: float
    fine: str
    """Finest level tiles present: base64 bitmap, row-major from the north-west, low bit first."""
    coarse: str | None = None
    """Other levels' tiles present, in index order, when a pack keeps only some of them."""
    size_bytes: int = Field(strict=True, ge=0)
    index_bytes: int = Field(strict=True, ge=0)
    """Length of the index at the start of the object."""
    height: CloudHeights | None = None
    storm: CloudStormDetail | None = None
    relief: CloudRelief | None = None


def relief_ref(
    relief: Mapping[tiles.Key, bytes] | None,
    storm: Mapping[tiles.Key, bytes] | None,
    heights: bool,
) -> CloudRelief | None:
    if not relief:
        return None
    offset, length = tiles.relief_index(heights, len(storm or {}))
    return CloudRelief(index_offset=offset, index_bytes=length)


def storm_ref(storm: Mapping[tiles.Key, bytes] | None, heights: bool) -> CloudStormDetail | None:
    if not storm:
        return None
    return CloudStormDetail(
        level=tiles.STORM_LEVEL,
        slots=tiles.storm_slots(storm),
        index_offset=tiles.storm_index_offset(heights),
        index_bytes=len(storm) * 8,
    )


class CloudColdTops(BaseModel):
    """Cold cloud tops where no lightning source sees (ADR 0038)."""

    path: str
    """Relative to the manifest: a `ColdTopsFile`."""
    count: int = Field(strict=True, ge=0)
    size_bytes: int = Field(strict=True, ge=1, le=MAX_COLD_TOPS_BYTES)


class CloudFrameRef(BaseModel):
    time: AwareDatetime
    """Observation time of the mosaic, for the HUD."""
    published_at: AwareDatetime
    product: str
    """Upstream file name."""
    reference: str
    """Surface temperature field the opacity was computed against."""
    textures: dict[str, CloudTexture]
    detail: CloudDetail | None = None
    cold_tops: CloudColdTops | None = None
    relief: dict[str, CloudTexture] | None = None
    """Relief light per tier, for far views (ADR 0044)."""


class CloudManifest(BaseModel):
    generated_at: AwareDatetime
    window_seconds: int
    attribution: str
    frames: list[CloudFrameRef]
    """Oldest first."""


class ArchiveCloudFrame(CloudFrameRef):
    expires_at: AwareDatetime
    """Conservative availability limit, before the bucket's lifecycle grace period."""

    @model_validator(mode="after")
    def valid_textures(self) -> "ArchiveCloudFrame":
        for tier, texture in self.textures.items():
            if (
                tier not in CLOUD_TIERS
                or not re.fullmatch(ARCHIVE_TEXTURE_PATTERN, texture.path)
                or not 1 <= texture.size_bytes <= MAX_CLOUD_FRAME_BYTES
            ):
                raise ValueError("invalid archive cloud texture")
        if self.detail and not re.fullmatch(ARCHIVE_DETAIL_PATTERN, self.detail.path):
            raise ValueError("invalid archive cloud detail")
        if self.cold_tops and not re.fullmatch(ARCHIVE_COLD_TOPS_PATTERN, self.cold_tops.path):
            raise ValueError("invalid archive cold tops")
        if any(
            not re.fullmatch(ARCHIVE_RELIEF_PATTERN, t.path) for t in (self.relief or {}).values()
        ):
            raise ValueError("invalid archive cloud relief")
        return self


class ArchiveCloudManifest(BaseModel):
    schema_version: int = Field(
        default=ARCHIVE_SCHEMA_VERSION,
        strict=True,
        ge=ARCHIVE_SCHEMA_VERSION,
        le=ARCHIVE_SCHEMA_VERSION,
    )
    day: date
    generated_at: AwareDatetime
    attribution: str = ATTRIBUTION
    frames: list[ArchiveCloudFrame] = Field(max_length=MAX_ARCHIVE_FRAMES)

    @model_validator(mode="after")
    def valid_observation_days(self) -> "ArchiveCloudManifest":
        if any(f.time.astimezone(UTC).date() != self.day for f in self.frames):
            raise ValueError("archive cloud manifest contains a different observation day")
        return self


def texture_name(time: datetime, product: str) -> str:
    """Time-sortable, and unique per upstream file so a revised mosaic never reuses a cached URL."""
    digest = hashlib.sha256(product.encode()).hexdigest()[:8]
    return f"{time:%Y%m%dT%H%M%SZ}-{digest}.webp"


def archive_path(tier: str, time: datetime, name: str) -> str:
    return f"{tier}/{time:%Y/%m/%d}/{name}"


def detail_path(time: datetime, name: str) -> str:
    """Tiles of a frame, under the archive root: written once, read by both manifests."""
    return f"detail/{time:%Y/%m/%d}/{name.removesuffix('.webp')}.tiles"


def relief_path(tier: str, time: datetime, name: str) -> str:
    return f"relief-{tier}/{time:%Y/%m/%d}/{name}"


def cold_tops_path(time: datetime, name: str) -> str:
    return f"cold-tops/{time:%Y/%m/%d}/{name.removesuffix('.webp')}.json"


def _under(root: str, refs: dict[str, CloudTexture] | None) -> dict[str, CloudTexture] | None:
    if refs is None:
        return None
    return {k: t.model_copy(update={"path": root + t.path}) for k, t in refs.items()}


class CloudPublisher:
    """`live` and `archive` are stores rooted at `live/clouds/` and `archive/clouds/`."""

    def __init__(
        self,
        live: LiveStore,
        archive: LiveStore,
        window: timedelta = WINDOW,
        attribution: str = ATTRIBUTION,
        storms: StormTracks | None = None,
    ) -> None:
        self.live = live
        self.archive = archive
        self.storms = storms
        self.window = window
        self.attribution = attribution
        self.frames: list[CloudFrameRef] = []
        self.expired: set[str] = set()

    async def restore(self) -> None:
        data = await self.live.get("manifest.json")
        if data:
            self.frames = CloudManifest.model_validate_json(data).frames

    def published(self) -> dict[datetime, str]:
        return {frame.time: frame.product for frame in self.frames}

    async def publish(
        self,
        time: datetime,
        product: str,
        reference: str,
        textures: dict[str, bytes],
        now: datetime,
        detail: Mapping[tiles.Key, bytes] | None = None,
        heights: Mapping[tiles.Key, bytes] | None = None,
        heights_reference: str = "",
        storm: Mapping[tiles.Key, bytes] | None = None,
        tops: cold_tops.ColdTops | None = None,
        relief: Mapping[tiles.Key, bytes] | None = None,
        relief_textures: Mapping[str, bytes] | None = None,
    ) -> CloudFrameRef:
        """Detail tiles and cold tops, textures, then the manifest, then the archive copies. Live
        textures that left the window are deleted on the next publish, so cached manifests still
        resolve."""
        time = time.astimezone(UTC)
        name = texture_name(time, product)
        detail_ref = (
            await self._detail(time, name, detail, heights, heights_reference, storm, relief)
            if detail
            else None
        )
        tops_ref = await self._cold_tops(time, name, tops) if tops is not None else None
        relief_refs = await self._relief(time, name, relief_textures) if relief_textures else None
        refs = {}
        for tier, data in textures.items():
            path = f"{tier}/{name}"
            await self.live.put(path, data, TEXTURE_HEADERS)
            width = TIERS[tier]
            refs[tier] = CloudTexture(
                path=path, width=width, height=width // 2, size_bytes=len(data)
            )
        frame = CloudFrameRef(
            time=time,
            published_at=now,
            product=product,
            reference=reference,
            textures=refs,
            detail=detail_ref.model_copy(update={"path": f"../../archive/clouds/{detail_ref.path}"})
            if detail_ref
            else None,
            cold_tops=tops_ref.model_copy(update={"path": f"../../archive/clouds/{tops_ref.path}"})
            if tops_ref
            else None,
            relief=_under("../../archive/clouds/", relief_refs),
        )
        before = self.frames
        frames = sorted([f for f in before if f.time != time] + [frame], key=lambda f: f.time)
        newest = frames[-1].time
        self.frames = [f for f in frames if newest - f.time < self.window]
        await self.live.put(
            "manifest.json", self.manifest(now).model_dump_json().encode(), MANIFEST_HEADERS
        )
        kept = {t.path for f in self.frames for t in f.textures.values()}
        for path in self.expired - kept:
            await self._delete(path)
        self.expired = {t.path for f in before for t in f.textures.values()} - kept
        await self._archive(frame, textures, now, detail_ref, tops_ref, relief_refs)
        await self._expire_details(now)
        return frame

    async def _detail(
        self,
        time: datetime,
        name: str,
        detail: Mapping[tiles.Key, bytes],
        heights: Mapping[tiles.Key, bytes] | None = None,
        heights_reference: str = "",
        storm: Mapping[tiles.Key, bytes] | None = None,
        relief: Mapping[tiles.Key, bytes] | None = None,
    ) -> CloudDetail:
        """Uploads the tiles as one object; the returned path is relative to the archive root."""
        path = detail_path(time, name)
        data = tiles.pack(detail, heights, storm, relief)
        await self.archive.put(path, data, PACK_HEADERS)
        return CloudDetail(
            path=path,
            tile_size=tiles.TILE,
            border=tiles.BORDER,
            levels=list(tiles.LEVELS),
            max_latitude=tiles.MAX_LATITUDE,
            fine=tiles.bitmap(detail, tiles.FINE_LEVEL),
            size_bytes=len(data),
            index_bytes=tiles.INDEX_SLOTS * 8,
            height=CloudHeights(
                levels=list(tiles.HEIGHT_LEVELS),
                max_km=tiles.HEIGHT_MAX_KM,
                index_offset=tiles.INDEX_SLOTS * 8,
                index_bytes=tiles.HEIGHT_SLOTS * 8,
                reference=heights_reference,
            )
            if heights is not None
            else None,
            storm=storm_ref(storm, heights is not None),
            relief=relief_ref(relief, storm, heights is not None),
        )

    async def _relief(
        self, time: datetime, name: str, textures: Mapping[str, bytes]
    ) -> dict[str, CloudTexture]:
        """Uploads the relief light of each tier; the paths are relative to the archive root."""
        refs = {}
        for tier, data in textures.items():
            path = relief_path(tier, time, name)
            await self.archive.put(path, data, TEXTURE_HEADERS)
            width = TIERS[tier]
            refs[tier] = CloudTexture(
                path=path, width=width, height=width // 2, size_bytes=len(data)
            )
        return refs

    async def _cold_tops(
        self, time: datetime, name: str, tops: cold_tops.ColdTops
    ) -> CloudColdTops:
        """Uploads the cells; the returned path is relative to the archive root."""
        path = cold_tops_path(time, name)
        data = cold_tops.encode(tops, time)
        await self.archive.put(path, data, COLD_TOPS_HEADERS)
        return CloudColdTops(path=path, count=len(tops), size_bytes=len(data))

    def manifest(self, now: datetime) -> CloudManifest:
        return CloudManifest(
            generated_at=now,
            window_seconds=int(self.window.total_seconds()),
            attribution=self.attribution,
            frames=self.frames,
        )

    async def _archive(
        self,
        frame: CloudFrameRef,
        textures: dict[str, bytes],
        now: datetime,
        detail: CloudDetail | None = None,
        tops: CloudColdTops | None = None,
        relief: dict[str, CloudTexture] | None = None,
    ) -> None:
        try:
            key = f"manifests/{frame.time:%Y-%m-%d}.json"
            previous = await self.archive.get(key)
            frames: list[ArchiveCloudFrame] = []
            if previous:
                try:
                    payload = json.loads(previous)
                    version = payload.get("schema_version") if isinstance(payload, dict) else None
                    if isinstance(version, int) and version != ARCHIVE_SCHEMA_VERSION:
                        log.error("unsupported cloud archive version; preserving existing index")
                        return
                    restored = ArchiveCloudManifest.model_validate(payload)
                    if restored.day != frame.time.date():
                        raise ValueError("cloud archive index has the wrong day")
                    frames = restored.frames
                except ValueError:
                    log.warning("rebuilding invalid cloud archive index", exc_info=True)
            refs = {}
            for tier, data in textures.items():
                path = archive_path(tier, frame.time, texture_name(frame.time, frame.product))
                await self.archive.put(path, data, TEXTURE_HEADERS)
                refs[tier] = frame.textures[tier].model_copy(update={"path": f"../{path}"})
            kept = [f for f in frames if f.time != frame.time and f.expires_at > now]
            archived = ArchiveCloudFrame(
                **frame.model_dump(exclude={"textures", "detail", "cold_tops", "relief"}),
                textures=refs,
                detail=detail.model_copy(update={"path": f"../{detail.path}"}) if detail else None,
                cold_tops=tops.model_copy(update={"path": f"../{tops.path}"}) if tops else None,
                relief=_under("../", relief),
                expires_at=now + ARCHIVE_RETENTION,
            )
            combined = sorted([*kept, archived], key=lambda f: f.time)
            if len(combined) > MAX_ARCHIVE_FRAMES:
                log.warning(
                    "cloud archive day capacity exceeded; retaining newest observations",
                    extra={"fields": {"day": str(frame.time.date()), "frames": len(combined)}},
                )
                combined = combined[-MAX_ARCHIVE_FRAMES:]
            manifest = ArchiveCloudManifest(
                day=frame.time.date(),
                generated_at=now,
                attribution=self.attribution,
                frames=combined,
            )
            await self.archive.put(key, manifest.model_dump_json().encode(), MANIFEST_HEADERS)
        except Exception:
            log.exception("cloud archive publication failed")

    async def _expire_details(self, now: datetime) -> None:
        """Cuts the detail packs published before the retention down to the tiles under the top
        storms, or deletes them, and updates their archive index."""
        cutoff = now - DETAIL_RETENTION
        for day in sorted({(cutoff - timedelta(days=1)).date(), cutoff.date()}):
            key = f"manifests/{day}.json"
            try:
                data = await self.archive.get(key)
                if not data:
                    continue
                manifest = ArchiveCloudManifest.model_validate_json(data)
                due = [
                    f
                    for f in manifest.frames
                    if f.detail and f.detail.coarse is None and f.published_at < cutoff
                ]
                if not due:
                    continue
                positions = await self._storm_positions([f.time for f in due])
                frames, stale = [], []
                for frame in manifest.frames:
                    if frame in due and frame.detail:
                        if positions is None and frame.published_at >= cutoff - STORM_GRACE:
                            frames.append(frame)
                            continue
                        kept = await self._storm_tiles(
                            frame.detail, (positions or {}).get(frame.time, [])
                        )
                        stale.append(frame.detail.path.removeprefix("../"))
                        frame = frame.model_copy(update={"detail": kept})
                    frames.append(frame)
                if frames != manifest.frames:
                    updated = manifest.model_copy(update={"frames": frames, "generated_at": now})
                    await self.archive.put(
                        key, updated.model_dump_json().encode(), MANIFEST_HEADERS
                    )
                for path in stale:
                    await self.archive.delete(path)
            except Exception:
                log.exception("cloud detail expiry failed", extra={"fields": {"day": str(day)}})

    async def _storm_positions(
        self, times: list[datetime]
    ) -> dict[datetime, list[Position]] | None:
        if self.storms is None:
            return {}
        try:
            return await self.storms.positions(times)
        except Exception:
            log.warning("storm catalog unreadable; detail packs wait", exc_info=True)
            return None

    async def _storm_tiles(
        self, detail: CloudDetail, positions: list[Position]
    ) -> CloudDetail | None:
        """A pack of the tiles under the storms, next to the full one; None when there are none."""
        keys = keys_under(positions)
        if not keys:
            return None
        path = detail.path.removeprefix("../")
        pack = await self.archive.get(path)
        if not pack:
            return None
        kept = {k: tile for k in sorted(keys) if (tile := tiles.unpack(pack, k))}
        if not kept:
            return None
        heights = (
            {
                k: tile
                for k in sorted(keys)
                if k.z in tiles.HEIGHT_LEVELS and (tile := tiles.unpack_height(pack, k))
            }
            if detail.height
            else None
        )
        storm = (
            {
                k: tile
                for k in sorted(keys_under(positions, (tiles.STORM_LEVEL,)))
                if (
                    tile := tiles.unpack_storm(
                        pack, k, detail.storm.slots, detail.storm.index_offset
                    )
                )
            }
            if detail.storm
            else None
        )
        light = (
            {
                k: tile
                for k in [*kept, *(storm or {})]
                if (
                    tile := tiles.unpack_relief(
                        pack,
                        k,
                        detail.storm.slots if detail.storm else "",
                        detail.relief.index_offset,
                    )
                )
            }
            if detail.relief
            else None
        )
        storm_path = f"{path.removesuffix('.tiles')}-storms.tiles"
        data = tiles.pack(kept, heights, storm, light)
        await self.archive.put(storm_path, data, PACK_HEADERS)
        log.info(
            "storm cloud detail kept",
            extra={"fields": {"path": storm_path, "tiles": len(kept), "bytes": len(data)}},
        )
        return detail.model_copy(
            update={
                "path": f"../{storm_path}",
                "fine": tiles.bitmap(kept, tiles.FINE_LEVEL),
                "coarse": tiles.coarse_bitmap(kept),
                "size_bytes": len(data),
                "storm": storm_ref(storm, heights is not None),
                "relief": relief_ref(light, storm, heights is not None),
            }
        )

    async def _delete(self, path: str) -> None:
        try:
            await self.live.delete(path)
        except Exception:
            log.exception("cloud texture delete failed", extra={"fields": {"path": path}})
