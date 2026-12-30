# 0047 · Fast replays draw a sample of the flashes

- Status: accepted
- Date: 2026-12-30
- Amends [0033](0033-lightning-looks-and-density.md) and point 1 of [0030](0030-bounded-aesthetic-license.md)

## Context

ADR 0033 draws a sample of the flashes in full in a storm view at replay speed, while every flash lights
the cloud. Clouds are now off by default, the map has none, and most replays open from a city or a date,
outside a storm view. There, every flash kept at least half a sprite. Over Salto on 30 December at 250 km,
4,800 flashes were lit in view at once at 3600×, each 100 to 400 px wide: a white screen, and a recent Mac
GPU at 100 %. From the globe, 3600× was a white disc over South America.

Every frame also sent the whole ring (up to 262,144 flashes) through the GPU, dark ones included, at any
speed, live too.

## Options

- **Simpler flashes, such as points.** Cheap, but thousands of points are as cluttered, and plain.
- **A lower speed limit.** Loses the view of a whole night in a minute.
- **A sample, where nothing else carries the other flashes.** Clear and cheap. Replay speed then hides
  flashes, so the site has to say so.

## Decision

At replay speed without afterglow, only a seeded sample is drawn wherever no lit cloud carries the others:
about 30, 15 and 8 flashes at once at 60×, 600× and 3600× from close, up to 1,500 over the whole globe.
Real time, live and the afterglows draw every flash. Only the flashes that can be lit now reach the GPU.

## Consequences

- A flash looks the same at every speed, and a shared link shows the same ones.
- The strongest flashes and ground strikes are likelier in the sample. Rates and counts keep every flash.
- The methodology page says that a sped up replay shows a sample.
- On the Salto replay, software rendering spends about 2 times less per frame at 1×, 3 times less at 60× and
  600×, and over 4 times less at 3600×.
- An afterglow of 1 or 30 minutes still draws every flash, and stays heavy from close.
