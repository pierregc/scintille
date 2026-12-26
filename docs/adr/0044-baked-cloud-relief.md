# 0044 · Cloud relief rendered with the frame

- Status: proposed (prototype, off in production)
- Date: 2026-12-26
- Would replace the volume of [ADR 0028](0028-cloud-relief.md) and the relief light of
  [ADR 0034](0034-one-cloud-relief.md) where it is adopted

## Context

From a plane, clouds are full of small billows. On the globe they are smooth: the opacity we serve
saturates, so a thick deck is one flat white. The relief is added in the browser, by marching rays
through columns of measured height under 1,600 km. It costs GPU time, so phones never get it, and
the heights come from the infrared at 2 km, too coarse for billows.

The maintainer asked whether the relief could be added once, when the clouds service renders the
hour, so that small GPUs only have to display it.

The visible channel already photographs the billows, at 1 km and at 0.5 km under strong storms
([ADR 0037](0037-storm-cloud-detail.md)). The service reads it to compute the opacity, then drops
its brightness.

## Options

- **Keep the relief in the browser.** Follows the sun and the camera exactly. Smooth, and absent
  from small GPUs.
- **Serve normals or finer heights and light them in the browser.** Follows the sun, but the light
  of a photograph cannot be turned into slopes, and two or three more channels cost more bytes.
- **Render the light with the frame** (prototyped). One more 8 bit plane, one multiplication in the
  browser.

## Prototype

1. **One light per texel**, 128 leaves it unchanged. On a cloud it is a brightness; on clear ground,
   the share of sunlight that gets past the clouds.
2. **By day, photographed**: the brightness of the visible channel over what a cloud lit by that sun
   shows around it (40 km). Darkness spread over 8 km is a thin cloud, not a shadow, and is mostly
   taken out.
3. **Elsewhere, computed** from the measured tops: slopes and cast shadows under the sun of the
   hour, high points over hollows at night. Shadows on the ground are always computed.
4. **Contract**: a relief tile right after each opacity tile of the pack, behind its own index, and
   one global texture per tier ([data contract](../data-contract.md#cloud-detail-tiles)). Clients
   that ignore them are unchanged. `SCINTILLE_CLOUD_RELIEF=1` turns it on, off by default.
5. **Client**: `?clouds=baked`, in development and previews only. No volume, no height tiles. Every
   tier reads the detail tiles, phones included.

No noise is added: every billow comes from a satellite image. The thickness of the columns that
cast shadows, the slope gain of the computed light and the strength of the contrast are choices.

## Measurements

Hour of 2026-12-25 21:00 UTC, all disks but Meteosat (no credentials on the test machine): Europe
and Africa use the coarse mosaic. Reference Mac, another job running at the same time.

**Service**, two workers as on the VPS:

| | Without | With relief |
|---|---|---|
| Render | 120 s | 218 s |
| CPU | 204 s | 367 s |
| Pack | 35.5 MB | 48.3 MB |
| Global textures, 2k and 4k | 1.29 MB | 1.62 MB |

**Browser**, headless Chrome on Metal, 1920 × 1080 at density 2, GPU time per frame of the whole
scene (median), 1,400 km over the Amazon and 900 km tilted over Argentina:

| Tier | Today | Baked |
|---|---|---|
| High, 6 million pixels | 12.3 and 13.3 ms, with the volume | 9.6 and 9.4 ms |
| Medium | 7.3 ms, flat | 7.4 ms |
| Low | 3.6 ms, flat, no detail tiles | 3.9 ms |

Baked light costs about as much as the flat layer without the volume (9.5 and 9.3 ms). Textures: 305
MB against 307 on high, 305 against 274 on medium, 70 against 48 on low. No old computer and no
real phone was measured.

Same hour, same view, today's flat layer (medium tier and phones), today's volume (high tier), then
baked:

![Flat](../immersive/baked-relief/amazon-flat.jpg)
![Volume](../immersive/baked-relief/amazon-volume.jpg)
![Baked](../immersive/baked-relief/amazon-baked.jpg)

Other views (tilted, far, night, phone) are in [`docs/immersive/baked-relief/`](../immersive/baked-relief/).

## What it cannot do

- **Sides.** Tilted, a cloud stays a painted sheet: no wall, no parallax, nothing hidden behind a
  tower. The volume does this, softly.
- **The moving sun.** The light is that of the frame's hour. Between two hours it crossfades: a
  shadow fades from one place to the other instead of sliding.
- **Night.** The visible channel sees nothing: the relief comes from 2 km heights and is softer.
- **Close views.** Under about 1 km per texel there is nothing more to show.
- **Old frames.** Those rendered before have no relief.

## Consequences if adopted

- VPS: about 1.8 times the render time, so 4 to 5 minutes an hour instead of 2 to 2.5 (estimated
  from the ratio above), and frames published that much later. The code is not optimized.
- R2: about 0.3 GB more for the day the full packs are kept and 0.25 GB for 30 days of global
  textures, plus the relief of the storm packs. Two more writes an hour. A visitor makes one more
  index read and one more texture read per frame, and no more tile reads.
- Phones would load detail tiles they do not load today: about 20 to 40 kB each.
- To decide: replace the volume, or keep it for tilted views on large GPUs and use the baked light
  on it.
