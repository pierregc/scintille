# CI/CD

How code goes from a pull request to production. Everything runs on GitHub Actions; there is no
other CI. This page is the map: what runs when, what each check protects, how the two production
targets (the site on Cloudflare, the data services on the VPS) are deployed, and the switches that
turn deploys on. Details live in [deploy](deploy.md), [secrets](secrets.md) and
[infra/terraform](../infra/terraform/README.md).

## The short version

- Every change goes through a PR into `main` ([AGENTS.md](../AGENTS.md)). A PR that is ready for
  review gets the `ci` jobs: gitleaks, then the data and web checks of the areas it touches, in
  parallel.
  Draft PRs run nothing; run the local commands instead.
- A merge into `main` deploys `web/` to `scintille.app`. Checks are not run again on `main`.
- A merge into `main` touching `data/` or `infra/compose/` builds the images and deploys the VPS.
- Render determinism is a manual run.
- A PR labeled `preview` gets its own Preview of the site, with a URL posted on the PR.
- Terraform is never applied automatically: PRs get a plan, `apply` is a manual run.
- **Budget.** Few jobs, run only when needed.

```mermaid
flowchart LR
    pr["Pull request"] --> checks["ci<br/>terraform / plan"]
    pr -- "label preview" --> preview["Preview<br/>pr-N on workers.dev"]
    checks --> merge["Merge into main"]
    merge --> webdeploy["web / deploy<br/>wrangler deploy"]
    merge --> imgdeploy["images / deploy<br/>GHCR, then SSH to the VPS"]
    webdeploy --> site["scintille.app<br/>Cloudflare Worker"]
    imgdeploy --> vps["OVH VPS<br/>Docker Compose"]
    manual["Manual run on main"] --> tfapply["terraform / apply"]
    tfapply --> cf["Cloudflare<br/>DNS, R2, zone settings"]
```

## Workflows

All workflows live in `.github/workflows/`. Typical durations are from recent runs; `ci` is estimated from the jobs it replaced.

| Workflow | Runs on | Jobs | Typical time |
|---|---|---|---|
| `ci` | Every PR that is not a draft | `secrets`, `changes`, `data`, `web`, `flashes` | 1 to 3 min |
| `web` | Push to `main` touching `web/**` or `countries.json`; PRs labeled `preview`, and their close; manual | `deploy`, `preview`, `preview-cleanup` | 1 min |
| `images` | Push to `main` touching `data/**` or `infra/compose/**`; manual | `build` (matrix), `smoke`, `rollback`, `lake`, `deploy` | 4 to 6 min |
| `render` | Manual | `determinism` | 5 min |
| `terraform` | PR touching `infra/terraform/**`; manual | `plan`, `apply` | 15 s |
| `retention` | Manual, `main` only | Read-only VPS storage evidence for #41 | Depends on bucket/metadata size |

Run a manual workflow from Actions > <workflow> > Run workflow, or `gh workflow run <workflow> --ref <branch>`.

`retention` reuses the production SSH configuration and serializes with VPS deployments. It streams
the reviewed collector into the existing pipelines container without deploying or changing policy,
then retains an aggregate evidence artifact for 14 days ([measurement runbook](retention.md)).

### `ci`: checks on pull requests

One job per area, in parallel; the repository is public, so runner minutes are free. It runs when
a PR is opened, pushed or reopened while not a draft, and when a draft is marked ready for review:

1. **`secrets`**: gitleaks scans the commits of the PR. A finding fails the check; never "fix" it by
   rewriting the check, rotate the secret ([secrets](secrets.md#rotation)).
2. **`changes`**: compares the PR with its base. Data checks run when `data/`, `fixtures/`,
   `web/src/contract/` or `docs/data-contract.md` change, web checks when `web/`, `fixtures/live/`,
   `fixtures/regions/`, `fixtures/cities/`, `countries.json`, `cities.json` or `city_maps.json` change, both when
   `ci.yml` changes. An area that did not change shows as skipped.
3. **`data`**, from `data/`: `uv sync --frozen`, `ruff check`, `ruff format --check`, `mypy`
   (strict), the contract check, then `pytest` (unit tests; `network` and `lake` tests are excluded
   by default).
4. **`web`**, from `web/`: the same commands a contributor runs locally (`check`, `lint`,
   `test`, `build`), plus `test:seo` (unique title, description and canonical URL per page, valid
   JSON-LD, no placeholder left, robots.txt, llms.txt and dated sitemap built, then every country
   and city page and every case of their answers from the built Worker) and `wrangler deploy --dry-run`, which validates
   the generated Wrangler config without uploading anything.
5. **`flashes`**, when the globe, its fixtures or its dependencies change: `pnpm test:flashes` opens the
   built site in headless Chromium on the fixtures only, freezes recorded flashes and measures the light
   they add, on the globe and on the map. It fails when a view loses half of its light; the captures are
   kept 7 days. After a wanted change of look, update the values in `web/scripts/flash-check.mjs`.

The contract check (`scintille-contract check --base <ref>`) regenerates the TypeScript contract in
`web/src/contract/` and fails if it differs from what is committed, or if the schema changed without
a `SchemaVersion` bump ([data contract](data-contract.md)). It compares against the PR base, which is
why the `data` job checks out the full history.

### `web`: the site

The checks run in `ci`. The three jobs here need Cloudflare and only run when the repository
variable `DEPLOY_ENABLED` is `true`:

- **`preview`** (PRs labeled `preview`, from this repository only, never forks): on the label and
  on every later push, builds the PR, appends
  `X-Robots-Tag: noindex` to `_headers`, migrates the visit counters of Previews, uploads it with `wrangler preview --name pr-<n>`, checks the
  header is served and posts or updates one comment on the PR with the URL. Previews are bound to
  the `scintille-live-preview` bucket, never production data.
- **`preview-cleanup`**: on close or merge of a PR labeled `preview`, deletes the `pr-<n>` Preview.
- **`deploy`** (push to `main` or a manual run on `main`, without re-running the checks): rebuilds with the production-only
  variables (Web Analytics token), migrates the [visit counters](visits.md), runs
  `wrangler deploy --message <sha>`, then polls `https://scintille.app/version.json` until it reports the
  commit just deployed (up to 5 minutes) and notes the deploy next to the counters.
  It checks out the full history: each page's `lastmod` in the sitemap is the day the markup of the
  page or its components last changed on `main` (`web/scripts/page-dates.mjs`). Country and city pages have none:
  their figures change every hour, not with a deploy. Last, it sends the
  pages whose `lastmod` moved to [IndexNow](https://www.indexnow.org/documentation)
  (`web/scripts/indexnow.mjs`); a failed call shows in the log and never fails the deploy. The key in
  `web/public/indexnow.txt` is public by design.
  Deploys are serialized by the `web-deploy-production` concurrency group and never cancelled.

To redeploy `main` without a change: Actions > web > Run workflow, or
`gh workflow run web.yml --ref main`.

### `images`: containers, the lakehouse and the VPS

Runs on every merge into `main` that touches `data/` or `infra/compose/`, and manually to check a
change to the stack that the local commands cannot cover.

A deploy restarts Dagster and kills its running runs. Before merging data changes during a long
backfill, set `VPS_DEPLOY` to `false`, then back to `true` and rerun `images` once it is done.

- **`build`**: one Docker image per service from `data/Dockerfile` (`scintille-ingest`,
  `scintille-pipelines`), with the GitHub Actions layer cache. On `main` it pushes
  `ghcr.io/pierregc/scintille-<package>:<sha>` and `:main`. On another branch it only builds.
- **`smoke`**: starts the VPS stack locally (`infra/compose/compose.local.yaml`, which layers the
  production compose file on the local lakehouse) and checks, in order: the Dagster webserver answers,
  the daemon passes its liveness check, containers run as the non-root user `10001`, `ingest`
  exposes metrics, the live manifest lists chunks with flashes,
  and the cloud manifest lists frames. This job reads the real NOAA buckets, so an upstream outage
  can turn it red.
- **`rollback`**: runs `infra/compose/test_deploy.sh`, which deploys a healthy release, then a broken
  one, and asserts that `deploy.sh` rolled back to the first one with its own compose file.
- **`lake`**: starts the local lakehouse from the root `compose.yaml` (Lakekeeper, Postgres, an S3
  store), runs the table migrations twice (the second run must report "up to date") and then
  `pytest -m lake` against it. Container logs are printed on failure.
- **`deploy`**: see [VPS deploy](#vps-deploy) below.

### `render`: deterministic frames

Builds the site against the fixture hour, serves it with the fixtures, renders 30 frames twice with
headless Chromium (SwiftShader) and requires byte-identical PNGs. It also measures a 1080p render and
uploads the frames as an artifact for 7 days ([render](render.md)). It fetches the Earth textures
from `data.scintille.app`, so it needs that host to be up. Manual only: run it on a PR branch that
touches the render path.

### `terraform`: Cloudflare infrastructure

- **`plan`** (PRs): `terraform fmt -check`, `init -backend=false`, `validate`, then a real `plan`
  against the R2 state if all secrets and variables are present, written to the job summary.
  Without credentials the plan is skipped with a notice, not failed.
- **`apply`** (manual run on `main` only, in the `terraform` environment, which can require an
  approval): `plan -out`, then `apply` of that exact plan. Run it with
  `gh workflow run terraform --ref main`.

## Deployments

### Site deploy

The site is one Cloudflare Worker, `scintille`, serving prerendered assets on `scintille.app`
([ADR 0005](adr/0005-hosting-and-dynamic-pages.md)). A deploy is atomic: the new version answers as
soon as `wrangler deploy` returns. Every build is stamped with its commit (`/version.json` and the
footer of the About sheet), which is how the `deploy` job and a human can tell what is live.

Rollback: Workers & Pages > `scintille` > Deployments > Rollback, or `wrangler rollback`; the durable
fix is a revert PR ([deploy](deploy.md#rollback)).

### VPS deploy

Ingestion and Dagster run on one OVH VPS with Docker Compose ([ADR 0008](adr/0008-ovh-vps.md)). On a
run of `images` on `main`, once `build`, `smoke`, `rollback` and `lake` are green, the `deploy` job (environment
`production`, serialized by the `vps-deploy` group):

1. writes the SSH key and the pinned host key from secrets;
2. copies `infra/compose/compose.yaml` to `/srv/scintille/releases/<sha>/` and `deploy.sh` to
   `/srv/scintille/`;
3. runs `deploy.sh <sha>` on the VPS as `deploy`.

`deploy.sh` pulls the `<sha>` images, runs `docker compose up --wait` and, if a healthcheck fails
within 180 s, starts the previous release again with its own compose file and exits non-zero, which
fails the job. It keeps the last five releases. Settings and secrets of the services live in
`/srv/scintille/.env` on the VPS, never in the repository; changing them is a manual step.

## Switches, secrets and variables

| Name | Kind | Used by | Effect |
|---|---|---|---|
| `DEPLOY_ENABLED` | Variable | `web` | `true` turns on `deploy`, `preview` and `preview-cleanup` |
| `VPS_DEPLOY` | Variable | `images` | `true` turns on the VPS `deploy` job |
| `VPS_HOST` | Variable | `images` | VPS address |
| `CF_WEB_ANALYTICS_TOKEN` | Variable | `web` | Public Web Analytics token, production builds only |
| `CLOUDFLARE_ZONE_ID`, `WORKERS_SUBDOMAIN` | Variables | `terraform` | Terraform inputs |
| `CLOUDFLARE_API_TOKEN` | Secret | `web` | Wrangler deploys and Previews (Workers Scripts Edit, R2 Read) |
| `CLOUDFLARE_ACCOUNT_ID` | Secret | `web`, `terraform` | Account for Wrangler and Terraform |
| `TF_CLOUDFLARE_API_TOKEN` | Secret | `terraform` | Terraform's own Cloudflare token |
| `TF_STATE_ACCESS_KEY_ID`, `TF_STATE_SECRET_ACCESS_KEY` | Secrets | `terraform` | R2 state bucket |
| `VPS_SSH_KEY`, `VPS_KNOWN_HOSTS` | Secrets | `images` | SSH as `deploy`, with a pinned host key |
| `GITHUB_TOKEN` | Built in | `images`, `web`, `ci` | GHCR push, the Preview comment, gitleaks |

The two deploy switches have different names for historical reasons: `DEPLOY_ENABLED` came with the
site, `VPS_DEPLOY` with the data services. Scopes and rotation of every secret are in
[secrets](secrets.md).

## Conventions in the workflows

Follow these when adding or editing a workflow:

- **Pin third-party actions to a commit SHA**, with the version as a comment
  (`uses: actions/checkout@<sha> # v7.0.1`). Base images in `data/Dockerfile` are pinned by digest.
- **Least privilege.** Every workflow starts with `permissions: contents: read`; a job that needs
  more asks for it (`packages: write` to push images, `pull-requests: write` for the Preview comment).
- **Secrets only where needed**, passed as `env` to the step that uses them, never interpolated into
  a `run:` script. Jobs that use secrets on PRs skip forks
  (`head.repo.full_name == github.repository`).
- **Concurrency.** One group per workflow and ref. PR runs cancel superseded ones; deploys never
  cancel and use their own group (`web-deploy-production`, `vps-deploy`, `terraform-apply`).
- **Minutes.** Each job is billed rounded up to the minute: add a step to an existing job rather than
  a new job, and keep anything slow or Docker based behind `workflow_dispatch`.
- **Timeouts.** Every job has `timeout-minutes`.
- **Path filters** list everything the workflow reads, including its own file. A new input (a fixture
  folder, a config file) must be added to the filter (or to the `Changed areas` step of `ci`) or the
  check silently stops covering it.
- **Same commands as locally.** CI calls the `pnpm` and `uv run` commands from
  [AGENTS.md](../AGENTS.md); if a check is worth running in CI, it is worth a local command.

## When a check is red

| Check | Usual cause | What to do |
|---|---|---|
| `ci / Data checks`, contract step | Schema changed without regenerating or bumping | `uv run scintille-contract generate`, bump `SchemaVersion` ([data contract](data-contract.md)) |
| `ci / Web checks`, `test:seo` | A page lost or duplicated its title, description or canonical, or broke its JSON-LD, or a country or city page answers wrong | Fix the page, see `web/scripts/check-seo.mjs`, `check-countries.mjs` and `check-cities.mjs` |
| `ci / Web checks`, `wrangler deploy --dry-run` | Invalid `wrangler.jsonc` or binding | Build locally and run the same command |
| `render / Compare frames` | Something non-deterministic in the render path | Look for time, random or async ordering in `web/src/globe` ([render](render.md)) |
| `images / smoke`, wait step | A service is unhealthy; logs are at the end of the job | Find the unhealthy container in the logs |
| `images / smoke`, manifest steps | No flashes or frames within 2 to 3 minutes; can be an upstream outage | Check the ingest logs, then NOAA availability |
| `ci / gitleaks` | Something looks like a secret | If real: remove it and rotate. If a false positive: allowlist it in a gitleaks config, in its own PR |
| `web / deploy`, version check | The new version is not served on `scintille.app` | See the step log, then Workers & Pages > Deployments |

A failure that also happens on `main` is not your PR's: say so on the PR rather than working around
it.

## Known issues

Found during the CI/CD review of October 2026, each tracked in its own ticket:

- #187: Dagster webserver and daemon race to create their storage on a fresh Postgres (flaky
  `smoke`).
- #190: `smoke` rebuilds the images instead of testing the ones that get deployed.
- #191: floating Node and uv versions, no automated updates of pinned actions and images.
- #192: duplicated web setup steps, Preview stamped with a commit it did not build.
- #193: no linting of workflows and shell scripts; deploy secrets wider than needed.
- #194: the VPS health gate does not cover `lake-writer` and `live-probe`.

Remove a line here when its ticket is closed.
