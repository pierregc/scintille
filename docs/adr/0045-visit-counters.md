# 0045 · Visit counters: daily totals instead of visits, in D1

- Status: accepted
- Date: 2026-12-29

## Context

Nobody knows whether the globe shows up, runs smoothly and holds the attention of its visitors. A
long quiet look matters as much as a busy one, so the measure must see both. Cloudflare Web Analytics
counts pages viewed and load times only. Search Console and Web Analytics keep the country and the
source of the traffic: they stay there.

Constraints: no cookie banner, no visitor identifier, nothing written on the device but a refusal,
0 $, and a globe that never notices the measure. The site opens a few times a day today.

Platform facts (official documentation, 2026-12-29, see Sources):

- D1 Free: 100,000 rows written a day for the whole account, deletes included. Storm search may use
  50,000 of them ([ADR 0027](0027-storm-search.md)). Past the cap, every write of the account fails until
  00:00 UTC.
- A D1 jurisdiction is set when the database is created and never changes. Workers anywhere may use it.
- D1 Time Travel restores a database to any minute of the last 7 days (Free) or 30 days (Paid). It
  cannot be turned off.
- WAF: 5 custom rules on Free, 2 used.

## Options

- **PostHog, Google Analytics, Umami, Clarity.** Ready to use. Rejected by the maintainer: a third
  party, an identifier or a banner, and none sees the globe itself.
- **One row per visit.** Every question can be asked later. Each row describes a person's visit, which
  needs consent, and a quiet site makes it easy to recognise.
- **Counters by week.** Hides a day with a single visitor better. The maintainer chose the day, to
  relate a change to a deploy.
- **Counters by day** (chosen).

## Decision

The page sends facts such as "60 s reached" or "wind shown", each at most once. The Worker adds them
to the counters of the day and forgets the message. No row describes a visit.

### Dictionary

[`web/src/visits/dictionary.ts`](../../web/src/visits/dictionary.ts) names 83 positions, with a rule and
an example each. The page and the Worker import the same file. Changing the meaning of a position is a
new version, stored with the counters, so that old totals keep their meaning.

The 27 positions of display and smoothness are counted by device (phone, tablet, computer) and by
browser, never both together. The Worker reads both families from the headers, then forgets them. The
sum of the devices is the total. An iPad says it is a Mac and counts as a computer. Every browser of an
iPhone counts as Safari, whose engine it runs.

### Message

`POST /api/visit`, `{"v":1,"d":"2026-12-29","b":[["<token>","<mask>"],…]}`: the version, the UTC day the
page was opened, and 1 to 13 pairs of a random 128 bit token and a 96 bit mask. The largest takes 628
bytes, the limit is 1,024.

- A pair never changes once made. Without an answer, the page sends it again with the next ones. The
  token is new for each pair: it recognises a repeat and links nothing.
- The day of opening may be today, the day before or the day after, for late messages and wrong clocks.
- Refused whole: an unknown field or version, an unused position, a position said twice, two results
  that exclude each other, another origin, a declared robot, `Sec-GPC: 1`.
- The page sends at its opening, at its result, at 30, 60, 120, 300, 600 and 1,800 s in the foreground,
  and up to 5 times when hidden: 13 messages at most.
- Answers have no body: 204 counted, 400 and 403 refused, 429 budget spent, 503 try again later.

### Storage

`scintille-visits` and `scintille-visits-preview`, in the `eu` jurisdiction.

| Table | Content | Kept |
|---|---|---|
| `counters` | Pages by day, version, position and slice (device, browser or none) | 90 days |
| `receipts` | Tokens already counted, by day of opening | 2 days |
| `months` | Monthly totals, without slices | 13 months |
| `days` | Rows written, and why the day is incomplete | 13 months |
| `deploys` | Day and short commit of each deploy | 13 months |

One transaction adds the counters, the receipts and the rows written. Nothing keeps the order of
arrival or a time of day: tables are sorted by key, and tokens are random.

A `scheduled` handler runs at 00:10 UTC. It deletes old receipts, turns the days older than 90 days
into monthly totals and leaves the incomplete ones out. A day without a row in `days` was not
measured, which is not the same as a day without a visitor.

### Budget

40,000 rows written a day: 35,000 for production, 5,000 for Previews. Each keeps 1,500 for the nightly
job. The transaction first pays for all its rows; past the budget the payment fails and nothing is
written. The day is then marked full, as is the day of opening. Storm search keeps its 50,000.

A visit of 97 s with a turn, a zoom, the wind and a storm writes 44 rows, deletion of its receipts
included: 29 counters, 5 receipts written then deleted, 5 payments. That leaves room for **about 760
such pages a day**. Measured on a local D1 (`store.test.ts`) and on the Preview, where a message takes about 0.3 s.

### Legal basis

Scintille is published from France. Audience measurement can be exempt from consent there when it only
serves the publisher, yields anonymous statistics and can be refused for good. This is our reading, not
legal advice.

- The purpose is to fix and improve the globe. Nothing is shared, sold or crossed with another source.
- Nothing is read from or written on the device before a refusal. A refusal is one fixed value (#563).
- The refusal and Global Privacy Control stop this measure and Cloudflare Web Analytics.

**What stays weak.** Counters are not anonymous by nature on a quiet site. On a day with one opened
page, the counters of that day are that visit: its device, its browser, how long it stayed, what it
tried. With 3 pages a day on average, about one day in seven is like that. It says neither who, nor from
where, nor at what time. What limits it:

- the page showing the figures is private;
- the detail lasts 90 days, then monthly totals drop the devices and the browsers;
- nothing links two days, two pages or a page to a search;
- **restoring or querying the D1 history to rebuild a visit is forbidden**, to the maintainer included.
  Time Travel only repairs a broken database.

The maintainer read this again before the collection started (#567).

### What is not protected

- **False messages.** The origin and the user agent can be forged, and two messages cannot be tied to
  one page. Someone can inflate the counters, within the budget. Such a day is marked by hand.
- **The Worker request quota**, 100,000 a day. A WAF rule stops a wrong shape before the Worker, not a
  forged one. `visit_off` stops everything.
- **Lost messages.** A last message can be lost: durations and features are minimums.
- **The iPhone.** Tried on a real Android phone, never on a real iPhone: read its figures with care.
- **IP addresses.** Cloudflare handles them to carry the request. We neither read nor keep them, and
  Workers Logs are off.

## Consequences

- The collection opened with #567, after the maintainer's written agreement. Anything but `open` in
  `VISITS_COLLECTION` closes it: the Worker then answers 403. Previews count in their own database.
- A question the dictionary does not ask has no answer in the past.
- `wrangler deploy` needs the database: migrations run before each deploy.
- All 5 free custom rules of the WAF are used.
- How to stop, mark a day or change the password: [visits](../visits.md).

## Sources

- https://developers.cloudflare.com/d1/platform/pricing/: rows written, per account, reset at 00:00 UTC.
- https://developers.cloudflare.com/d1/platform/limits/: Time Travel, 10 databases on Free.
- https://developers.cloudflare.com/d1/configuration/data-location/: jurisdictions.
- https://developers.cloudflare.com/waf/custom-rules/: 5 rules on Free.
- https://www.cnil.fr/fr/cookies-solutions-pour-les-outils-de-mesure-daudience: conditions of the exemption.
- https://www.cnil.fr/sites/default/files/2025-07/outil_d_auto-evaluation_mesure_d_audience.pdf:
  small numbers, a refusal that lasts.
