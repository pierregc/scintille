# 0042 · Map mode: MapLibre on OpenFreeMap tiles under the globe scene

- Status: accepted
- Date: 2026-11-28
- Amends [0002](0002-astro-plus-raw-threejs.md), [0020](0020-immersive-storm-view.md) and [0022](0022-surface-imagery.md)

## Context

The camera stops 400 km above the ground ([ADR 0020](0020-immersive-storm-view.md)): lower, the
500 m imagery shows its texels. Telling which towns a storm is over needs a view a few tens of km
wide and a map with town names. [ADR 0022](0022-surface-imagery.md) kept map lines out of the
imagery but left room for an information layer of its own. Infrastructure must stay free.

The maintainer chose the direction on 2026-11-27 (#507): MapLibre GL JS in globe projection under
the Three.js scene, vector tiles from the OpenFreeMap public instance (OpenMapTiles schema), a dark
style of our own, loaded only when the map opens. PR #514 prototypes it, on by default in PR previews and behind `?map=1` in development
(Shift+M back to the globe). The map then goes to production, on by default, `?map=0` to turn it off.

## Options

- **MapLibre on OpenFreeMap public tiles.** Vector tiles sharp at every zoom, names in any
  language, no key, no account, no cost. No uptime promise.
- **MapLibre on a Protomaps extract hosted on R2.** Same rendering, our own copy of the data, but
  storage beyond the free tier (below).
- **OpenStreetMap raster tiles on the existing tile loader.** No second renderer, but names baked
  in a light style, blurry between zoom levels, and a tile usage policy that rules out heavy use.
  Not prototyped: the camera match of the first option held.

## Measurements

Prototype at `f73d07d` plus the wheel fix, dev server on the fixtures, real tiles from
`tiles.openfreemap.org`, headless Chromium on Metal on the reference Mac, 2026-11-28.

| | Desktop (1440 × 900) | Phone emulation (Pixel 7, CPU 4× slower) |
|---|---|---|
| Script, loaded only with the map | 289 kB + 158 kB gzip (MapLibre and worker) | same |
| Map shown after the view drops to 400 km (first tile drawn) | 0.55 to 0.66 s | 1.2 s |
| All tiles of the 400 km view loaded | 0.77 to 0.88 s | 1.4 s |
| 400 km to the 30 km floor, all tiles | 0.35 s | 0.18 to 0.25 s |
| Transfer, 400 km, floor and a tilted floor view | 4.3 MB, 39 requests | 2.3 MB, 16 requests |
| Main thread per frame, map on / off (median, p95) | 0.8 / 0.4 ms, 1.8 / 0.9 ms | 3.0 / 1.5 ms, 7.0 / 3.5 ms |
| Frame rate, map on / off | 60 / 46 to 57 fps | 58 to 60 / 59 to 60 fps |

- **Camera match.** Map and scene put the same ground points within 1e-9 px at the globe, 400 km
  and 30 km, straight down and tilted up to 80° (`web/scripts/map-check.mjs`).
- **Floor.** At 30 km over Toulon the map shows town and village names, main and minor roads and
  dashed municipal boundaries; at 400 km over Provence, cities and main roads.
- **Flashes.** They stay in the scene, screened over the map: their halos show over the dark map.
  The map has no sun shading, so day and night views look the same apart from the flashes.
- **Frame cost.** The map replaces the Earth, clouds and atmosphere, so desktop frames are cheaper
  with the map than without it. In phone emulation the map doubles the main thread work per frame,
  still far under a frame. A real phone GPU is not measured.
- **Slow host** (every tile request delayed 3 s): the globe stays as it is and fully usable at 60
  fps; the map appears after 4 to 8 s, no error.
- **Host down** (every request refused): the globe stays as it is at 60 fps, the map never shows,
  one console warning (`AJAXError` on the TileJSON). The floor views then show the clouds and the
  imagery, as without the map.

### Self hosted fallback

`pmtiles extract --dry-run` on the Protomaps daily build of 2026-11-28 (120 GB at zoom 15):

| Extract | Size |
|---|---|
| World, zoom 9 | 1.6 GB |
| World, zoom 10 | 3.8 GB |
| World, zoom 11 | 8.1 GB |
| World, zoom 12 | 18 GB |
| World, zoom 13 | 36 GB |
| World, zoom 14 | 69 GB |
| Europe (25° W to 45° E, 34° to 72° N), zoom 12 / 13 / 14 | 6.8 / 13 / 25 GB |
| France, zoom 14 | 4.7 GB |

The 30 km floor straight down draws zoom 11 to 12 tiles, a tilted floor view zoom 13 near the
camera. R2 already holds about 12.7 GB (2026-11-14) for 10 GB free, so no extract fits the free tier
today. Protomaps also uses its own schema: the style would need rewriting.

### OpenFreeMap terms, read on 2026-11-28

Terms of service last updated 2026-11-24. No registration, no API key, no cookies; no limit on map
views or requests for the public instance; commercial use allowed. Attribution required:
"OpenFreeMap © OpenMapTiles Data from OpenStreetMap", added by MapLibre's attribution control (on in
the prototype). No SLA: the service may stop at any time without notice. Automated collection is
not allowed except offline downloads (3,000 tiles and 50 MB at most each). The public instance is
funded by donations.

## Decision

1. **Renderer.** MapLibre GL JS in globe projection, on a canvas of its own under the Three.js
   canvas. The scene camera stays the only one the visitor moves; the map follows it each frame.
   Over the map the scene draws only light (flashes, bloom, stars, cyclone marks) and is screened
   onto it. This amends ADR 0002: a second renderer, for the map only, loaded the first time the
   camera comes within 3,000 km of the ground.
2. **Tiles.** The OpenFreeMap public instance, OpenMapTiles schema, with our dark style (water,
   borders, roads, place names). Attribution always shown. No self hosted copy while R2 has no room.
3. **Floor and switch.** Below 500 km the map opens by itself, in a 0.7 s cross fade, and the
   camera goes down to 40 km. This amends ADR 0020: the imagery is never seen below 500 km; there
   the map, not the imagery, carries the detail. Going back above 525 km fades back to the imagery.
4. **No clouds over the map.** Clouds belong with the Blue Marble imagery only; they fade out with
   it and come back with it as the visitor's cloud setting says. The map shows flashes, bloom,
   stars and cyclone marks.
5. **A layer of its own.** The map is a separate mode drawn under the scene, never lines over the
   imagery. This is the information layer ADR 0022 left room for; its decision against vector
   overlays on the imagery stands.
6. **Fallback.** The map shows only once the host has sent a tile. A slow or dead host leaves the
   globe as it is; nothing else depends on it.

## Consequences

- A visitor can name the towns under a storm, at no infrastructure cost.
- The map depends on a donation funded service with no guarantee. If it ends, the globe keeps
  working without the map; a self hosted extract (Europe at zoom 12 is 6.8 GB) needs R2 room first,
  or a paid plan.
- The prototype measures phones by emulation only. The maintainer let the map go to production on
  2026-12-09 before a real phone was measured.
