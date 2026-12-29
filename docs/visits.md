# Visit counters

What they are and why: [ADR 0045](adr/0045-visit-counters.md). What each counter means:
[`dictionary.ts`](../web/src/visits/dictionary.ts). Run the commands from the repository root, after
`pnpm -C web exec wrangler login`.

## Read the figures

`https://scintille.app/private/visits/`: Cloudflare's challenge, then any user name and the
[password](#change-the-password-of-the-private-page). `?example` shows invented pages, marked as such.

Today opens by default. It shows aggregate counters since midnight UTC, with the start in local
time. The visible tab checks the same address every 20 seconds. Reload if Cloudflare asks to verify
access again. History and invented figures do not poll. One open tab makes at most 4,320 scheduled
updates per day. At three D1 queries and fewer than 1,000 rows per update, that is 12,960 queries
and under 4.32 million rows. The daily limits are shared with other tabs and workloads.

The last 14, 30 and 90 UTC days include today. Pale columns and rows mark incomplete days.
Shares include all measured pages except days marked `tests`. The volume comparison uses pages
per complete day, including measured days with zero pages. The monthly record also excludes today
and all other incomplete days. The 90-day view has no previous period.

A view of 90 days reads about 5,000 rows at 6 pages a day and 10,000 at 20, of the 5 million a day D1
gives. Previews have no password, so the page answers 404 there. To see it on a computer, put
`VISITS_PASSWORD=<anything>` in `web/.dev.vars` and run `pnpm -C web dev`.

## Stop the collection

**Now**, before the Worker runs: Cloudflare dashboard > `scintille.app` > Security > Security rules,
turn on `Visits: refuse everything`. Tried on 2026-12-29: it blocked within seconds. Then set `enabled = true` on `visit_off` in
`infra/terraform/edge.tf`, or the next apply turns it off again.

**For good**: set `VISITS_COLLECTION` to `closed` in `web/wrangler.jsonc`, remove `PUBLIC_VISITS` from
the build of `.github/workflows/web.yml`, and merge. The nightly job
keeps deleting old data.

Pages already open stop at their next message. Then mark the day.

## Mark a day

A marked day is shown as incomplete and never reaches a monthly total. The budget marks `full` by
itself. Mark by hand the day the collection starts or stops, a day of tests or false messages, an
outage:

```sh
pnpm -C web exec wrangler d1 execute VISITS --remote --command \
  "INSERT INTO days (day, gap) VALUES ('2026-12-29', 'outage') ON CONFLICT (day) DO UPDATE SET gap = excluded.gap"
```

Use one word: `started`, `stopped`, `tests`, `outage`. To take it back, set `gap` to `NULL`. A day older
than 90 days is already in its month: too late to mark it.

## Where it is on

Two switches, both needed: `PUBLIC_VISITS` at build time puts the page module
([`page.ts`](../web/src/visits/page.ts)) and its paragraph of the Privacy page in the build, and
`VISITS_COLLECTION` opens the route. Production and Previews have both.

A refusal (Privacy page) or Global Privacy Control keeps the module and the Cloudflare Web Analytics
script from loading. To try the counters by hand, set a user agent: headless browsers are refused.

## Change the password of the private page

```sh
openssl rand -base64 32 | tr -d '\n' | tee /dev/tty | pnpm -C web exec wrangler secret put VISITS_PASSWORD
```

It shows the password once, for the password manager, and replaces the old one at once. Without the
secret the page answers 404.

## Look at the budget

```sh
pnpm -C web exec wrangler d1 execute VISITS --remote --command "SELECT * FROM days ORDER BY day DESC LIMIT 14"
```

`written` is the rows used of the 35,000 of the day.

## Never

Do not use D1 Time Travel to look at what a visit did. It only repairs a broken database, and a restore
also brings back receipts and counters already deleted: run it, then wait for the next nightly job.

## Change the database

Add a file to `web/migrations/visits/`. It runs before the next deploy, and before each Preview on
`scintille-visits-preview`. The code already online must work with the new schema.
