# Cloud look: analysis and validation

Companion to [ADR 0031](adr/0031-cloud-look.md): why the relief clouds of ADR 0028 looked broken,
what replaced them, how the result was checked against observations, and what remains. The rules
themselves live in the ADR and in [immersive view](immersive-view.md#clouds-in-relief).

## Diagnosis

Four independent defects, plus one data gap, measured on the reported capture (storm follow,
Kampene, 2026-10-27 08:50 UTC) and on live frames of 2026-10-29.

| Symptom | Cause | Fix |
|---|---|---|
| Repeating grid | One 64³ Perlin-Worley tile, period 22 km, axis-aligned in Earth-frame km. The capture's autocorrelation peaks on a 49 × 22 km lattice | Hashed gradient noise without period, only where the observed neighbourhood calls for it |
| Cotton grain | Noise cells of 0.25 to 5.5 km under 1 km pixels, no filtering by footprint | Octaves finer than 2.5 window texels dropped |
| Hatching, even without noise | March started at a jittered offset with steps up to 16 km near the vertical, so tops were skipped at random | Closed-form integration of each column crossing, low-discrepancy jitter averaged by the history |
| Grey anvils | Sunlight baked at 0, 4, 8 and 12 km only; 13 to 16 km tops read the 12 km value | Sun baked at the ground and at each column's own top |
| Relief on Kampene | Detail tiles and heights had expired (kept 24 h): the noise invented every shape | No height, no volume: the flat layer shows, pixel by pixel |

## Before and after

Same live scene, same moment, old renderer on the left, new on the right (2026-10-29 around
22:40 UTC, Chromium on the reference Mac).

Kampene, the reported view. The frame has no heights any more, so the flat layer shows, sharp and
without invented relief:
![Kampene](immersive/cloud-look/kampene.jpg)

Pacific at noon, `window` pose: frosted cotton and grey lakes, then white clouds in relief with the
blue haze toward the horizon:
![Pacific window](immersive/cloud-look/pacific-window.jpg)

Pacific at noon, `iss` pose: uniform grain and plastic edges, then smooth plateaus and fibrous edges
drawn from the visible channel:
![Pacific iss](immersive/cloud-look/pacific-iss.jpg)

Vaupés storm (Colombia) at dusk, storm follow: dark mush, then peach-lit towers casting long shadows
on lower clouds:
![Vaupés follow](immersive/cloud-look/vaupes-follow.jpg)

Vaupés, `window` pose:
![Vaupés window](immersive/cloud-look/vaupes-window.jpg)

New renderer only. Left, an anvil plateau with flashes visible on and through it, isolated cumulus
and their shadows. Right, Central Africa at night: the flash lights the cloud around it and leaves
no trail on the next frame:
![Anvil and night](immersive/cloud-look/anvil-night.jpg)

## Against ISS photographs

Two NASA astronaut photographs in conditions close to the captures (public domain, NASA Earth
Observatory and Gateway to Astronaut Photography).

Northeast Brazil at sunset (ISS060-E-71360, "Long, Tall Shadows") against the Vaupés follow view.
Same physics: pink tops, long cast shadows. Our shadows still show 1 km steps:
![ISS long shadows](immersive/cloud-look/iss-long-shadows.jpg)

West Africa, 2015-07-16 (anvil, towers and a field of small cumulus) against an anvil `window` view.
The smooth bright plateau and shadowed cumulus match; the dense field of small cumulus is missing,
because the infrared barely sees warm low clouds:
![ISS anvil](immersive/cloud-look/iss-anvil.jpg)

## Against the written brief

The maintainer's brief describes ten genera seen from space and the light of a low and a high sun.

| Brief | Render | Match |
|---|---|---|
| Anvil: a fan, a large irregular palette | Smooth plateaus at observed tops, radiating streaks on the margins | Yes |
| A dome rises above the anvil and casts a small shadow | Domes on tops above their 8 km ring, computed shadows | Yes |
| A low sun reveals every bump with stretched shadows | Stronger relief at a grazing sun, long cast shadows | Yes |
| Ivory, peach or pink, blue-grey hollows | Sun reddened by the air under each height, blue-grey sky ambient | Yes |
| A high sun flattens shadows, surfaces look almost flat | Short shadows; relief on towers, overshooting tops, walls and creases; broad decks in a lowered, stylised light; whites kept below white | Departs on purpose (second review) |
| Cirrus: filaments, wisps, nearly invisible | Thin veil on semi-transparent edges, fibres along iso-lines | Partly |
| Cumulus: islands of relief, shadow beside them | Relief and ground shadow where the infrared sees them | Partly |
| Stratocumulus: closed and open cells | No invented cells: too warm for the infrared | No |
| Repeating, mechanical motif (what to avoid) | No periodic texture anywhere | Avoided |

## Midday

The first version of the PR looked right at dawn and dusk but flat at noon, and softer than the flat
layer. Measured on replays of 2026-10-29 at local noon (sun 64 to 85°), with three independent
analyses (code, captures, research on astronaut photographs at a high sun):

| Cause | Effect | Change |
|---|---|---|
| Sunlit colour above 1 on every cloud pixel, no tone curve | Clipped to plain white: no shading could show | Highlight shoulder from 0.6, hue kept; exposure 0.86 under a high sun |
| Opacity eased to 0.8 | 20 % of the sea through every deck: grey, see-through clouds, observed texture squashed | Clouds eased to 0.95; flashes still veiled as if 0.8 |
| Slope term halved under a high sun, read over 4 km | Under 1 % of shading from relief | Incidence of 3 km slopes on dense tops, 1.5× steeper, faded when looking along the sun; grey sun-facing walls; creases from the sky each top sees |
| 1 km window on the screen centre | Magnified foreground drawn from 2 km texels, blocky holes at dusk | Fine windows centred lower on screen, kept nested |
| Tops stored in 8 bits (78 m steps) | Contour stripes inside towers | Field kept in half floats |
| Billows `0.707 − \|n\|` | Sharp ridges, tops raised 0.9 km on average where they apply | Rounded domes, zero on average, at 4 and 8 km on active tops |

Old (first version of the PR) on the left, now on the right.

Towers at noon, seen from above: the contour stripes are gone, the tops whiter.
![Towers at noon](immersive/cloud-look/noon-towers.jpg)

Storm follow at noon: white decks instead of grey, shaded towers.
![Follow at noon](immersive/cloud-look/noon-follow.jpg)

Nadir at noon: as white and smooth as photographs at a high sun.
![Nadir at noon](immersive/cloud-look/noon-nadir.jpg)

Dusk keeps its warm light and long shadows.
![Dusk](immersive/cloud-look/dusk-after-noon.jpg)

**Tried and rejected.** Drawing slopes 4× steeper under a high sun, a larger swell and lumps on
every sheet gave relief everywhere, but as grey marbling seen from above and a dimpled deck at dusk
(left: rejected, right: kept):
![Rejected](immersive/cloud-look/noon-rejected.jpg)

Astronaut photographs at a high sun (ISS029-E-7925, ISS015-E-27689, ISS006-E-23043,
ISS017-E-14836, ISS024-E-5396) show relief as bright rounded lumps on overshooting tops, grey walls
in oblique views and short shadows, while broad anvils stay smooth and nearly white. The first
midday update followed that: noon relief only where the clouds have shape, not painted on every
deck. The second review found it too flat and asked for more, even if stylised (below).

Still softer than the flat layer: the march draws half the screen resolution, so small cumulus and
edges lose some sharpness (about 0.7 of the flat layer's finest detail in oblique views).

### Stylised deck light

Second review: "more relief on the large decks at noon, even if more stylised, without marbling or
orange peel". Under a high sun the decks now take a light of their own, baked with the 4 and 8 km
windows:

- **Shape**: the observed dense tops, spread by Gaussians 6 and 16 km wide in the 4 km window
  (12 and 32 km in the 8 km one, toward the horizon). Nothing finer: no
  billow crease, no 2 km texel and no noise reaches it, so no line or regular dimple can appear.
  On a flat observed deck it stays flat; the swell (14 km) is smoothed away.
- **Light**: the 6 km shape drawn 6× steeper (tilt at most 45°), lit by the sun lowered to 40°
  with its own azimuth; hollows below their 16 km surroundings up to 18 % darker, so they read
  from any side, the sun behind the camera included (northern winter at noon, north up). The
  shaded side turns a little bluer, as sky-lit cloud does, rather than grey.
- **Where**: large decks only, dense over most of their 16 km surroundings; isolated towers keep
  the light of their own slopes. On the top, fading within about a kilometre below it; thin edges
  take their deck's light, so no bright line follows the border of a hole. It fades in from 20° to
  49° of sun elevation and is off at night: dusk replays differ from before by 0.2 grey levels on
  average.

First version (left), now (right), same replays as above.

Nadir at noon: the deck's broad shape instead of a white plain.
![Deck light, nadir](immersive/cloud-look/noon-deck-nadir.jpg)

Storm follow at noon: the anvil and the deck beside it in relief.
![Deck light, follow](immersive/cloud-look/noon-deck-follow.jpg)

Storm follow over the Pacific deck: rounded swells where the first version was a white plain.
![Deck light, Pacific deck](immersive/cloud-look/noon-deck-sheet.jpg)

`window` pose at noon: undulations toward the horizon.
![Deck light, window](immersive/cloud-look/noon-deck-window.jpg)

**Tried and rejected** (left: rejected, right: kept). Reading the shape on three rings of 8 points
instead of smoothing it drew polygons and ghost copies of each top; lighting only the densest texels
left a bright line along every hole; the same light on every cloud stained small clouds over land
khaki (live, Gulf of Guinea, 2026-10-30 14 UTC). Filling the shade with bluish light instead of
tinting it halved the relief, which the highlight shoulder already compresses:
![Rejected deck light](immersive/cloud-look/noon-deck-rejected.jpg)

## Relief from afar

Third review: "all these reliefs visible from farther away; it seems you have to zoom in quite
low to see them". Measured on the same replays from the orbit floor (1,274 km) to 5,000 km:

| Height | What hid the relief |
|---|---|
| From about 600 km | Cells and 4 km billows under 4 march pixels; 8 km billows from about 1,300 km |
| 1,800 to 2,800 km | The crossfade to the flat layer: relief halved at 2,300 km, dense decks thinned (0.95 shown as 0.72) |
| Above 2,800 km | The flat layer: one colour, no shading, no shadows, although the height tiles are loaded up to about 7,700 km |
| Everywhere | The highlight shoulder compresses relief on bright tops 3.5 to 7× |

Three designs were weighed (code analysis, research on cartographic relief shading and real-time
cloud renderers, a judge). Raising the volume itself showed relief at 3,500 km in a quick try, but
as fine dimples with a hard seam where the 8 km window ends, at the full cost of the march. The
chosen way follows small-scale relief shading in cartography: generalise first, then shade. The
coarse windows hold texel means of the observed tops; their broad shape, spread over 1.5 and 4
texels, is lit with slopes steeper as the window coarsens (6, 8.5 and 12×, as hillshading raises its
exaggeration at small scales) and read from the window whose texel spans about 3.4 screen pixels,
so its shapes are 10 to 40 pixels across at any height. It is drawn at full resolution, after the
highlight shoulder, by the composite on the volume and by the flat layer, which also takes the
shadows of taller clouds. Under a low sun its slopes keep the contrast of a 40° sun, so dusk gets no
stronger than noon from that light; the real light and shadows carry it. Close views keep the accepted light: it comes in where a pixel covers
0.9 to 1.6 km. Details in [ADR 0031](adr/0031-cloud-look.md#decision).

Before (left), after (right).

2,600 km, straight down, at noon: the crossfade had flattened the deck.
![Far relief, 2,600 km](immersive/cloud-look/far-2600.jpg)

3,500 km, 45° tilt: the flat layer, now shaded.
![Far relief, 3,500 km tilted](immersive/cloud-look/far-3500-tilt.jpg)

5,000 km, straight down: the deck's broad shape.
![Far relief, 5,000 km](immersive/cloud-look/far-5000.jpg)

Colombia at dusk, 3,500 km: masses lit from the side and the shadows of taller clouds.
![Far relief at dusk](immersive/cloud-look/far-dusk.jpg)

After, zooming out from 1,400 to 3,400 km over the same deck: no step where the volume hands over
to the flat layer (1,800 to 2,800 km).
![Zoom out](immersive/cloud-look/far-zoom.jpg)

Relief (RMS of the 3 to 12 pixel band over dense cloud, % of the mean) at noon straight down: 7.3,
7.4, 2.8 and 3.3 before at 1,274, 2,000, 2,600 and 3,500 km; 7.3, 7.8, 7.4 and 7.2 after. The near
poses (`iss`, `window`, storm follow) differ by 0.1 to 0.3 grey levels on average. The light of the
far relief fades out before the height tiles stop loading (6,500 to 7,700 km straight down on a
1,000-pixel-tall view): the whole globe stays flat. The flat layer stays a little bluer than the volume, as the atmosphere hazes it as a
shell at 10 km.

## One relief at every height

QA of 2026-11-05 (#427): no relief on arrival, relief from mid zoom, then a burnt white and a
different, softer relief close up; the far relief invented large shapes on wide decks. Three lights
took turns with height. [ADR 0034](adr/0034-one-cloud-relief.md) keeps one: the relief light, at
full resolution and one moderate exaggeration from the whole globe to the floor, the flat layer's
colour and haze for the volume, and a sharpened cover close up.

Late afternoon, 20,000 to 400 km, before and after.
![Zoom at dusk](immersive/relief-qa/dusk-zoom.jpg)

Noon, the same zoom.
![Zoom at noon](immersive/relief-qa/noon-zoom.jpg)

A wide deck at noon: the large invented lumps are gone.
![Deck](immersive/relief-qa/deck.jpg)

Close up: the burnt white is gone and cumulus edges are crisper.
![Close up](immersive/relief-qa/close.jpg)

## The volume near the ground only

Review of 2026-12-09 (#521): the crossfade around 2,300 km was the most expensive frame of the site,
and the volume, marched at half resolution, was softer there than the flat layer under its relief
light. The volume now starts under a camera height of 1,600 km and is whole at 1,300 km. Seen from
above the picture is the same. Tilted views between 1,600 and 2,800 km are sharper and flatter, and
the ground keeps its cloud shadows only where the volume shows.

A view tilted 45° from 1,790 km up, before and after.
![Volume range](immersive/cloud-look/volume-range.jpg)

Frame cost at 4K on the reference Mac (median, still then panning): 17.1 and 18.5 ms to 14.1 and
14.2 ms from above at 2,300 km; 15.8 and 17.5 ms to 14.4 and 14.4 ms in the tilted view above. The
crossfade, now between 1,300 and 1,600 km, costs 17.6 ms where the volume alone cost 16.1; below it
nothing changes.

## Bounds and cost

Style bounds (ADR 0030 rule 2) hold at five places, read back from the shader in full precision
with `cloudVolume.styleCheck()`: mean cover difference at most 0.0013 (bound 0.05), worst 4 km block
0.073 (bound 0.1), saturated tops within 0.95 km (bound 1 km). Frame cost on the reference Mac stays
at the first version's level. Tables in [ADR 0031](adr/0031-cloud-look.md#measurements).

No new R2 object or byte: the renderer uses the tiles already published; storm packs, which keep
only level 4 heights, load those from afar too. The deck light and the far relief are shading only:
cover and tops, and so the bounds, do not move. The coarse windows' texel means are observations
averaged, not styling.

## Hover cloud type: evaluation

Not implemented. Hovering a cloud to outline it and show its type, size and area is feasible at no
R2 cost wherever heights exist: live and over the last 24 hours everywhere, and for 30 days under
the ten strongest storms of each day.

- **Pipeline**: a class map baked on the GPU with the style pass, read back once per satellite frame
  or window move (1 MB), connected components in a worker (about 6 ms measured on a 512² window),
  the object under the pointer found by a ray to the top, not the ground. Nothing per frame.
- **Labels**: cumulonimbus only when flashes are observed (WMO rule), "probable" otherwise; anvil,
  overshooting tops (Bedka 2010 test), high cloud of the cirrus family, mid-level cloud, low cloud
  field by day. The JMA satellite classes (Ci, Cm, St, Sc, Cu, Cg, Cb) name genera "for
  convenience"; finer genera (altostratus, cirrocumulus) are never shown alone.
- **Figures**: area (`R² Δλ (sin φN − sin φS)` per texel), equivalent diameter, top range, number
  of overshooting tops, flashes per minute, change over the last hour.
- **Outline**: a thin interface line on hover, like the storm outline, never drawn into the clouds
  (ADR 0030 rule 4). A tap on phones.
- **Effort**: about four days. Start with storm anatomy (cumulonimbus, anvil, overshooting tops),
  reliable and striking; other families later with careful wording. A 30-day catalogue everywhere
  would need an hourly height image (about 0.1 to 0.15 GB over 30 days, estimated).

## Steady in motion

Zooming and tilting made the clouds vibrate (#440), most of all toward the horizon at full tilt, and
even a still picture never quite held. Measured frame by frame in headless Chromium, the camera's own
motion taken out, four causes:

- **A still picture that kept boiling**: the volume marches a quarter of its pixels per frame with
  jittered rays and kept each new one at 5 %, so the picture never settled; it was clamped to the
  four rays around, which a ray grazing far clouds often all miss, and any ray that hit or missed a
  cloud passed for a change of cover (60 %). A still view now averages every ray since it stopped,
  down to 1/128 a ray, held within the sixteen rays around, and a change of cover counts only beyond
  what those rays disagree on.
- **Relief light shimmering toward the horizon**: it was read at the height this frame's rays saw,
  so each km of jitter moved the lookup by tens of km in a grazing view. It is now read where the
  line of sight crosses the tops the field holds.
- **Sparkling cloud edges while the view moves**: each new ray weighed 35 % and showed as a dot. A
  moving view now keeps its rays in place, spreads each new ray over its neighbours and gives it 12 %.
- **Dark band toward the horizon**: the flat layer stepped aside wherever heights were known on its
  13 km shell, while the volume met lower clouds further along the line of sight, past the heights
  it knew. The layer now also checks where its line of sight comes down to 0.5 km.

Pixels changing by more than 4 and by more than 12 grey levels from one frame to the next once the
camera's motion is taken out, 1600 × 1000 at 2×, same data before and after:

| Camera | Before > 4 | After > 4 | Before > 12 | After > 12 |
|---|---|---|---|---|
| Still at the floor, full tilt | 2.7 % | 0.009 % | 0.60 % | 0.002 % |
| Still at 700 km, tilted 58° | 0.83 % | 0.002 % | 0.16 % | 0.0001 % |
| Turning 4° at the floor, full tilt | 3.2 % | 0.42 % | 0.54 % | 0.007 % |
| Tilting 86° to 90° at the floor | 2.4 % | 0.14 % | 0.46 % | 0.015 % |
| Tilting 50° to 54° at 450 km | 1.4 % | 0.22 % | 0.16 % | 0.009 % |
| Tilting 0° to 80° at 450 km | 5.2 % | 4.1 % | 0.83 % | 0.46 % |
| Zoom 2,600 to 500 km, tilted 45° | 1.7 % | 0.54 % | 0.16 % | 0.036 % |
| Zoom 3,000 to 500 km, straight down | 1.0 % | 0.64 % | 0.036 % | 0.019 % |

Marching every pixel every frame while the view moves (2.8 ms more) made it worse: sharper but more
aliased. What remains in motion is the grain of a volume marched at half the CSS resolution.

After a stop the picture settles within a second and then holds; after a 25 min jump in scene time a
still view meets the picture drawn directly at the new time within 20 frames.

Full tilt with a still camera, and what changes between two frames:
![Steady toward the horizon](immersive/cloud-look/horizon.jpg)

Top: an oblique view. Bottom: what changes between two frames of a slow tilt, the camera's motion
taken out:
![Steady in motion](immersive/cloud-look/motion.jpg)

Depth precision is not involved: the near plane stays at half the gap to the closest shell, at least
125 km from the 400 km floor, so the depth buffer resolves 0.1 m at 450 km and 2 m at 2,000 km.

## Open points

- Frame cost on a mid-range laptop (Iris Xe, `medium`) and on a phone is estimated, not measured;
  so is a far window bake there (about 1.5 to 2 ms on the reference Mac).
- Within 9° of the subsolar point far relief at noon keeps its hollows and domes only (no sun azimuth).
- The lift of semi-transparent anvil edges is assumed; validate against GOES `ACHA2KMF`.
- Warm low clouds stay faint; no stratocumulus cells.
- Shadows at a very low sun keep 1 km steps.
- Old replays without heights show the flat layer close up.
