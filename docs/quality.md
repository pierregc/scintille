# Quality tiers

`web/src/globe/quality.ts` defines three presets. Every visual feature declares its behaviour per
tier there.

| Setting | `low` | `medium` | `high` |
|---|---|---|---|
| Earth textures | 2k | 4k | 4k |
| Pixel ratio cap | 1 | 1.5 | 2 |
| Drawing buffer budget, whatever the screen | 1.5 million pixels | 3.5 million | 6 million |
| Flashes on the GPU | 65,536 around the playhead | whole live window | whole live window |
| Clouds lit by flashes (#64) | off | on | on |
| Flash light map | none | 1024 × 512 | 1024 × 512 |
| Bicubic cloud filtering | off | on | on |
| Bloom on flashes (#58) | off | off | on (about 0.5 ms GPU per frame) |

- **Initial tier**: phones (coarse pointer, small screen), weak GPUs (Mali, older Adreno, PowerVR,
  Intel HD/UHD, software renderers) and devices with 2 GB of memory or less start `low`; known strong
  GPUs (Apple M, NVIDIA, Radeon RX/Pro) start `high`, except dedicated GPUs of 2014 to 2020 under a
  GTX 1070 (GTX 9xx, GTX 1050 to 1060 and 1650, Radeon RX 4xx and 5xx, Radeon Pro 4xx, 5xx, 5300M,
  5500M and Vega 16/20), which start `medium` (#523); anything else `medium`.
- **Frame rate**: 60 fps for the first 7 s and for 7 s after each gesture or flight, then 30: the globe
  turns half a CSS pixel per frame at most. 30 without the focus (`pace.ts`).
- **Runtime**: if the average frame rate stays under 75% of that rate for 3 s, the globe drops one tier
  (at most every 3 s, never back up). Pixel ratio, cloud light and post-processing follow at once;
  textures, flash capacity and the flash light map's size keep what was loaded.
- **Override**: `?quality=low|medium|high`. The current tier is on the canvas as `data-quality`.

The `high` budget was 9 million pixels until #523. On a 4K screen the frame falls from 17.4 to 14.6 ms
at 2,300 km and from 11.0 to 9.6 ms on the whole globe (reference Mac, median). A crop at real size:
![Pixel budget](images/pixel-budget.jpg)
