# 0044 · Cloud relief rendered with the frame

- Status: accepted
- Date: 2026-12-26, accepted on 2026-12-27 after a review of the preview
- Replaces the volume of [ADR 0028](0028-cloud-relief.md) and the relief light of
  [ADR 0034](0034-one-cloud-relief.md) on every frame that carries its own relief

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
- **Render the light with the frame** (chosen). One more 8 bit plane, one multiplication in the
  browser.

## Decision

1. **One light per texel**, 128 leaves it unchanged. On a cloud it is a brightness; on clear ground,
   the share of sunlight that gets past the clouds.
2. **By day, photographed**: the brightness of the visible channel over what a cloud lit by that sun
   shows around it (40 km). Darkness spread over 8 km is a thin cloud, not a shadow, and is mostly
   taken out.
3. **Elsewhere, computed** from the measured tops: slopes and cast shadows under the sun of the
   hour, high points over hollows at night. Shadows on the ground are always computed.
4. **Contract**: a relief tile right after each opacity tile of the pack, behind its own index, and
   one global texture per tier ([data contract](../data-contract.md#cloud-detail-tiles)). Clients
   that ignore them are unchanged. `SCINTILLE_CLOUD_RELIEF=1` turns it on; production sets it.
5. **Client**: every tier draws it and reads the detail tiles, phones included. No volume, no height
   tiles. A frame without relief keeps the volume on `high` and the flat layer elsewhere. In
   development and previews, `?clouds=flat|volume` compares.

No noise is added: every billow comes from a satellite image. The thickness of the columns that
cast shadows, the slope gain of the computed light and the strength of the contrast are choices.

## Measurements

Hour of 2026-12-25 21:00 UTC, all disks but Meteosat (no credentials on the test machine): Europe
and Africa use the coarse mosaic. Reference Mac, another job running at the same time.

**Service**, two workers. On the VPS a frame took 17 to 27 minutes before this change, 46% of its
CPU time spent in the kernel: the lean memory settings of the container give every large array back
to the system. The render processes now start without them, the wide blurs run on a coarser grid,
and the night and the clear sky skip what they do not need. In a Linux container with the limits of
the VPS (2 CPUs, 3 GB), 13 blocks of the same frame:

| | Before | Lean settings dropped | With relief |
|---|---|---|---|
| Render | 14.9 s | 10.3 s | 15.5 s |
| CPU, user and system | 20.6 and 8.4 s | 19.3 and 0.8 s | 29.7 and 0.4 s |

The whole frame with relief takes 165 s there and 2.0 GB at its peak. The pack goes from 35.5 to
48.3 MB, the global textures (2k and 4k) from 1.29 to 1.62 MB.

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

## Limits

- **Sides.** Tilted, a cloud stays a painted sheet: no wall, no parallax, nothing hidden behind a
  tower. The volume does this, softly.
- **The moving sun.** The light is that of the frame's hour. Between two hours it crossfades: a
  shadow fades from one place to the other instead of sliding.
- **Night.** The visible channel sees nothing: the relief comes from 2 km heights and is softer.
- **Close views.** Under about 1 km per texel there is nothing more to show.
- **Old frames.** Those rendered before have no relief.

## Consequences

- VPS: about the render time of before, since the kernel time saved pays for the relief.
- R2: about 0.75 GB more once 30 days are kept, a cent a month. Two more writes an hour. A visitor
  makes one more index read and one more texture read per frame, and no more tile reads.
- Phones load detail tiles they did not load before: about 20 to 40 kB each.
- The volume only serves frames older than this change. The archive keeps them 30 days: from the end
  of January 2027 the volume, its height tiles and their pages in the pack can be removed.
