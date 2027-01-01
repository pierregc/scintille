# Deployment

The site (`web/`) is one Cloudflare Worker named `scintille`, deployed with Wrangler from GitHub
Actions ([ADR 0005](adr/0005-hosting-and-dynamic-pages.md)). Every page is prerendered except the
country pages (`/live/<country>/`) and the city pages (`/es/live/ecuador/guayaquil/`,
[ADR 0046](adr/0046-city-pages.md)), which the Worker renders from `regions/` and `cities/` in R2 and
keeps 5 minutes at the edge.

For the map of every workflow, check and switch, start with [CI/CD](ci-cd.md).

## Configuration

`web/wrangler.jsonc`, read by `@astrojs/cloudflare` at build time:

| Setting | Value | Why |
|---|---|---|
| `main` | `src/worker.ts` | Astro's handler, with the country and city pages loaded before the first request. |
| `assets.run_worker_first` | `false` | Static files are served before the Worker runs, free and unmetered. |
| `cache.enabled` | `false` | With Workers Cache on, every asset request is billed as a Worker request. Astro's `cacheCloudflare()` is not used either. |
| `routes` | `scintille.app`, `custom_domain: true` | Wrangler attaches the apex as a Worker Custom Domain and Cloudflare issues its certificate. |
| `workers_dev` / `preview_urls` | `false` / `true` | Production answers only on `scintille.app`; Previews still get `workers.dev` URLs. |
| `r2_buckets` | binding `LIVE` → `scintille-live` | Production data. |
| `d1_databases` | `SEARCH` → `scintille-search`, `VISITS` → `scintille-visits` | Storm search ([ADR 0027](adr/0027-storm-search.md)), visit counters ([ADR 0045](adr/0045-visit-counters.md)). |
| `vars` | `VISITS_*` | The visit counters: closed or open, allowed origin, rows a day ([visits](visits.md)). |
| `triggers.crons` | `10 0 * * *` | Nightly job of the visit counters. |
| `observability.enabled` | `false` | Logs can keep IP addresses. |
| `previews.d1_databases` | `scintille-search-preview`, `scintille-visits-preview` | Same reason as the bucket. |
| `previews.r2_buckets` | binding `LIVE` → `scintille-live-preview` | Previews never see production data. |

`web/public/_headers` sets the security headers on every asset: a Content Security Policy limited to
the site, `data.scintille.app` and the Cloudflare analytics beacon, no framing, `Referrer-Policy` and
`Permissions-Policy`. Stylesheets are never inlined (`build.inlineStylesheets: 'never'`) so `style-src`
stays `'self'`. A new origin the page loads from must be added to the policy. The country and city pages
get the same headers from `web/src/middleware.ts`.

Server code reads the bucket with `import { env } from 'cloudflare:workers'` and `env.LIVE`.

The build (`pnpm -C web build`) writes the assets to `web/dist/client/` and a generated Wrangler
config there; `wrangler deploy` and `wrangler preview` pick it up through
`web/.wrangler/deploy/config.json`. Always build before running them.

## Production

On every push to `main` that touches `web/` or `countries.json`, the `deploy` job of the `web`
workflow builds and runs `wrangler deploy`. The checks already ran on the PR (`ci`) and are not
repeated. Deploys never run in parallel. To redeploy without a change, run the workflow by hand:
Actions > web > Run workflow on `main` (`gh workflow run web.yml --ref main`).

## Version

Every build is stamped with the commit it was built from, its build time and, on a Preview, the PR
number (`web/scripts/build-info.mjs`, from `SCINTILLE_COMMIT`, `GITHUB_SHA` or `git`). The About
sheet of the front page ends with `Build <short sha> · <date> UTC`, linked to the commit (or the PR on
a Preview), and `/version.json` serves the same data:

```sh
curl https://scintille.app/version.json   # {"commit":"5c470ef…","pr":null,"builtAt":"2026-10-11T19:30:42.000Z"}
```

On `main`, the commit is the merge commit GitHub shows on the merged PR. After `wrangler deploy`, the
`deploy` job waits until `version.json` reports the commit it deployed and fails otherwise.

## Previews

Each pull request labeled `preview` that touches `web/` gets a Preview named `pr-<number>`:

- URL: `https://pr-<number>-scintille.<account-subdomain>.workers.dev`, posted as a comment on the PR
  and updated on each push.
- Bound to `scintille-live-preview` through the `previews` block. Wrangler is run with
  `--ignore-base-config`, so nothing set in the dashboard can add a binding.
- Sends `X-Robots-Tag: noindex`: Cloudflare adds it on `workers.dev` Preview URLs, and the workflow
  also appends it to `_headers` for the Preview build only. The job fails if the header is missing.
- Shows the pages of `fixtures/regions/` and `fixtures/cities/`, at the date of the fixtures. The others
  answer 503.
- Deleted when the PR is closed or merged.

A PR cannot write to `scintille-live`: the only binding a Preview gets is the preview bucket,
`web/scripts/deploy-config.test.ts` fails if `previews` ever names the production bucket, and the
deploy token has no R2 write access. Pages in a Preview still read the public feed and textures on
`data.scintille.app` from the browser, read-only. A PR that edits both the config and its test could
still bind production: review any change to `web/wrangler.jsonc` and `.github/workflows/web.yml`.

## Secrets and variables

| Name | Kind | Use |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | Actions secret | Account-owned token: Workers Scripts Edit, Workers R2 Storage Read ([secrets](secrets.md)) |
| `CLOUDFLARE_ACCOUNT_ID` | Actions secret | Passed to every Wrangler call, so Wrangler never calls user-only endpoints |
| `DEPLOY_ENABLED` | Actions variable | `true` turns on the `deploy`, `preview` and `preview-cleanup` jobs |
| `CF_WEB_ANALYTICS_TOKEN` | Actions variable | Public Cloudflare Web Analytics site token, injected in production builds only; unset means no beacon |
| `PUBLIC_VISITS` | Build variable, in `web.yml` | Puts the [visit counters](visits.md) in the build, in production and in Previews |

`DEPLOY_ENABLED` stays unset until the buckets exist: a deploy with an R2 binding to a missing bucket
fails. Deploys pass `--x-auto-create=false` so Wrangler never tries to create a bucket from CI.

## One-time setup

1. **Create the two buckets** in the dashboard (or let Terraform create them, [infra/terraform](../infra/terraform/README.md)):
   Storage & databases > R2 > Overview > Create bucket.
   - Name `scintille-live`, Location: Automatic, with the location hint "Eastern North America
     (ENAM)", default storage class Standard. Create.
   - Same for `scintille-live-preview`.
   - Leave both private: no public development URL, no custom domain yet.
2. **Check the `workers.dev` subdomain** exists: Workers & Pages > Account details > Subdomain.
   Preview URLs use it.
3. **Check the apex DNS records** of `scintille.app` (DNS > Records). The Custom Domain creates its own
   record for the apex; in CI Wrangler overrides any existing `A`, `AAAA` or `CNAME` on the apex without
   asking. Delete them yourself first if you want to see what goes away.
4. **Seed the preview bucket** from the repository fixtures (uses your own Wrangler login, not the
   CI token):
   ```sh
   pnpm -C web exec wrangler login
   pnpm -C web r2:upload fixtures --preview
   ```
5. **Upload the Earth textures** to `scintille-live` (see [Textures](#textures)).
6. **Turn deploys on**: `gh variable set DEPLOY_ENABLED --body true`.
7. Add the `preview` label to an open PR to check its Preview, then merge to deploy production.

## Textures

Globe textures are generated locally and never committed ([assets](assets.md)). Production loads
them from `https://data.scintille.app/textures/v2/<tier>/<name>.webp`, stored in `scintille-live`
under `textures/v2/` with `Cache-Control: public, max-age=31536000, immutable`:

```sh
brew install basis_universal
pnpm -C web textures
pnpm -C web r2:upload textures
```

The files are immutable: after regenerating them with different content, bump the version in
`web/scripts/r2-upload.mjs` and in the default of `texturesRoot` (`web/src/globe/earth.ts`).

The surface pyramid goes to `textures/v3/` the same way, tiles first and its manifest last, once
`check-tiles.mjs` has passed ([assets](assets.md#surface-pyramid)):

```sh
pnpm -C web r2:upload surface
```

Wrangler goes through the Cloudflare API, which answers 429 and 504 past a few objects per second:
the first publication took 1 h 40 for 16,909 tiles. The command resumes on its own and sends only
the tiles the public domain does not serve yet; it can also be run again after an interruption.

`data.scintille.app` (public custom domain on `scintille-live`) and its CORS policy are declared in
[infra/terraform](../infra/terraform/README.md). Until they are applied, the production globe has
neither textures nor live data.

## Local development

`pnpm -C web dev` runs the site on `workerd` through the adapter, with a local `LIVE` bucket kept in
`web/.wrangler/state/` (git-ignored). Seed it from the fixtures:

```sh
pnpm -C web r2:upload fixtures --local
```

The globe itself still fetches the live feed from the browser, so it keeps using the fixture server
(`python3 fixtures/serve.py`) in place of `data.scintille.app`; the local bucket is for server code.

## Rollback

- **Fast**: Workers & Pages > `scintille` > Deployments, pick the previous version, Rollback. Or
  locally: `pnpm -C web exec wrangler versions list`, then
  `pnpm -C web exec wrangler rollback <version-id> --message "<reason>"`.
- **Durable**: revert the commit on `main` through a PR; the merge redeploys.

A rollback restores code, assets and bindings of that version. It never touches R2 data.

## After the first deploy

```sh
curl https://scintille.app/robots.txt                  # our robots.txt
curl -A GPTBot -sI https://scintille.app/ | head -n 1  # HTTP/2 200
curl -sI https://pr-<number>-scintille.<account-subdomain>.workers.dev/ | grep -i x-robots-tag  # noindex
```

## Sources

- https://developers.cloudflare.com/workers/previews/ and its Configuration, Resources and Custom
  domains pages: the `previews` block (top-level bindings not inherited), R2 isolation by binding
  another bucket, `X-Robots-Tag: noindex` on `workers.dev` Preview URLs. `wrangler preview` needs
  Wrangler 4.135+ and is in open beta.
- https://developers.cloudflare.com/workers/wrangler/commands/workers/: `wrangler preview`, `preview delete`.
- https://developers.cloudflare.com/workers/configuration/routing/custom-domains/: Custom Domains.
- https://docs.astro.build/en/guides/integrations-guide/cloudflare/: adapter, dev on `workerd`.

## Data services

Ingestion and Dagster run on the VPS ([ADR 0008](adr/0008-ovh-vps.md)) with Docker Compose, from
`infra/compose/compose.yaml`: `postgres` (Dagster storage and pipeline state), `dagster-webserver`,
`dagster-daemon`, and `ingest` (opt-in until the hot path service, #35), plus `live-probe`
([operations](operations.md)) and `active-storms` (`storms/active.json`, 1 CPU and 1 GiB,
[ADR 0021](adr/0021-active-storm-cells.md)). `clouds` (cloud textures, [hot path](hot-path.md)) only starts when
`.env` sets `COMPOSE_PROFILES=clouds`.

- **Images.** `data/Dockerfile` builds one image per package (uv, non-root user `10001`, pinned base
  digests, no secrets). The `images` workflow builds both on every merge touching `data/` or `infra/compose/`; on `main` it pushes
  them to GHCR as `ghcr.io/pierregc/scintille-<package>:<sha>` and `:main`.
- **Smoke test.** The same workflow starts the stack with the local lakehouse and checks the
  webserver, the daemon liveness and the non-root user.
- **Deploy.** On a run on `main`, the `deploy` job copies `compose.yaml` to `/srv/scintille/releases/<sha>/`
  and `deploy.sh` to `/srv/scintille`, then runs `deploy.sh <sha>`: pull, `up --wait`, and on a
  failed health check, back to the previous SHA with its own compose file. It only runs once the
  repository variable `VPS_DEPLOY` is `true`. The `rollback` job tests that path on every run
  with a release that changes a command.
- **Dagster UI.** Bound to the VPS loopback: `ssh -L 3000:localhost:3000 deploy@<host>`, then
  http://localhost:3000. Never published.
- **Logs.** `SCINTILLE_LOG_DRIVER=journald` on the VPS: `journalctl CONTAINER_NAME=<container>`.

### Local

```sh
docker compose -f infra/compose/compose.local.yaml up -d --build --wait dagster-webserver dagster-daemon lakekeeper
docker compose -f infra/compose/compose.local.yaml run --rm lake-init
```

The webserver is on http://localhost:3000, with the local lakehouse from `compose.yaml`.

### First deploy (by hand, once)

1. On the VPS, as `deploy`: `mkdir -p /srv/scintille`, then create `/srv/scintille/.env` from
   `infra/compose/.env.example` (`chmod 600`).
2. `docker login ghcr.io` as `deploy` with a token that can only read packages.
3. In GitHub: secrets `VPS_SSH_KEY` (a key for `deploy` only) and `VPS_KNOWN_HOSTS`
   (`ssh-keyscan <host>`), variables `VPS_HOST` and `VPS_DEPLOY=true`.
