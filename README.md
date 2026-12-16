# Mobile OS Shell

A personal, local-first web OS shell backed by one MongoDB database and one
append-only event log. The shell UI, REST/SSE API, offline IndexedDB mirror,
framing-proxy browser, and ingestion workers all run from this repository.

See `ARCHITECTURE.md` for the design and API reference, and `GOALS.md` for the
product goals.

## Quick start

Requirements:

- Node.js (runs the server, workers and tests; `./bin/msr` is the legacy
  qnode/QuickJS launcher and is no longer used by the jobs).
- MongoDB running as a replica set `rs0` at `127.0.0.1:27017` (data at
  `/data/mongodb` on this host).
- Official Nomad package for supervised workers (`nomad` on PATH, Arch package
  `nomad`, tested with v2.1.1).

Install JS dependencies:

```bash
npm install
```

`postinstall` runs `scripts/patch-mongodb.mjs`, an idempotent qnode
compatibility patch for the official MongoDB driver (documents over 16 KiB).
Re-run it manually with `node scripts/patch-mongodb.mjs` if you ever replace
`node_modules/mongodb` without running install scripts.

Seed the shell icon catalog (pinned glyphs plus the full Tabler set) with:

```bash
npm run icons:import
```

Run the server in the foreground:

```bash
npm start
# or: node server/server.mjs
```

It listens on `127.0.0.1:3000` (API/UI shell) and `127.0.0.1:3001` (web framing
proxy). Override with `HOST`, `PORT`, `ORBIT_WEB_PROXY_PORT`, `MONGODB_URI`
(default `mongodb://127.0.0.1:27017/?replicaSet=rs0`), and `MONGODB_DB`
(default `db`).

## Nomad setup (host services)

systemd owns host services (`mongod`, `nomad.service`); Nomad owns application
processes using the `raw_exec` driver. No Docker or Podman is used.

```bash
# one-time host setup (already applied on this machine)
sudo pacman -S --noconfirm nomad
sudo install -m 0644 deploy/nomad.hcl /etc/nomad.d/local.hcl
sudo install -m 0644 deploy/tmpfiles.d/nomad.conf /etc/tmpfiles.d/nomad.conf
sudo systemd-tmpfiles --create /etc/tmpfiles.d/nomad.conf
nomad config validate /etc/nomad.d
sudo systemctl enable --now nomad
```

`deploy/tmpfiles.d/nomad.conf` gives `/var/lib/nomad` mode `0711` so `raw_exec`
tasks running as `ken` can traverse to their allocation directories while the
allocation/task directories stay restrictive.

Manage jobs from the repository root:

```bash
# validate/plan all specs
npm run jobs:plan

# submit/update the always-on shell jobs (world-* are excluded)
npm run jobs:run

# include the opt-in heavy enrichment workers too
npm run jobs:run:all

# or individually:
nomad job run -detach deploy/jobs/orbit-server.nomad.hcl

# inspect
nomad job status
nomad job status orbit-server
nomad alloc status <alloc-id>
nomad alloc logs -f <alloc-id> orbit-server

# stop
nomad job stop orbit-server
```

Job specs in `deploy/jobs/`:

- `orbit-server`: shell server + framing proxy.
- `journal-forward`: mirrors systemd journal into `log.appended` events.
- `github-discover`, `github-fetch`: GitHub enumeration/content workers.
- `world-wiki` (opt-in): four sharded Wikipedia enrichment groups; CPU-heavy.
- `world-gmail` (opt-in): Gmail item to world model enrichment; CPU-heavy.
- `google-sync`: incremental Google sync for enabled sources.

The world enrichers are deliberately stopped by default. Start them with
`npm run jobs:run:all` (or an individual `nomad job run`) only when you want
the bulk world-model pass; they can saturate the CPU and spin up the fan.

All specs use `/usr/bin/env -C <cwd> ...` because this Nomad version rejects
task-level `cwd`. GitHub workers read `db.secrets.github_token`. Accounts →
GitHub → **Create GitHub credential** creates an OAuth app owned by your
GitHub account (device flow on, token expiry off) and stores a non-expiring
token; this needs a github.com login in the Browser app. If the token is
revoked later, run the same action again.

## Tests and checks

```bash
npm test          # custom runner; records the run in MongoDB
npm run test:msr  # same suite under bin/msr
npm run check
```

`test/harness.mjs` implements the small API the suite uses (`test`,
`describe`/`it`, `before`/`after`, `beforeEach`/`afterEach`, skip/todo).
`test/run.mjs` runs one file per child process and receives the results as a
single JSON line on stdout — no temporary result files. A process per file is
the isolation boundary: `lib/mongo.server.js` caches its database, the offline
test replaces global `fetch`, and qnode shares top-level module scope.

Every run is recorded in `test_runs` + `test_cases` (capped history) and can be
read from an unlocked shell:

- `GET /api/tests/summary` — run count, pass rate, streak, latest run.
- `GET /api/tests/runs?limit=&ok=` — recent runs.
- `GET /api/tests/runs/:id` — one run with per-case verdicts and errors.

`--no-record` (or `ORBIT_TEST_NO_RECORD=1`) skips the database write. Test
databases are throwaway `MONGODB_DB` databases; the run history goes to the
configured database (default `db`) and is additive. This is separate from
lambda tests: `POST /api/code/test` evaluates a function in the server process and
records verdicts in `code_tests`.

Suites:

- `test/core.test.mjs` — event log, projections/state, commands, logs.
- `test/http-sse.test.mjs` — HTTP routes, SSE replay/live/cursor, removed routes.
- `test/offline.test.mjs` — IndexedDB paint/outbox/flush with `fake-indexeddb`.
- `test/test-runs.test.mjs` — run/case persistence and trend summaries.
- `test/workspace.test.mjs` — expectation evaluation, Drive row normalization,
  stable Drive-id file paths.

## Runtime notes

### Event log and API

- Append-only log: `db.events`; state/logs/commands/progress derive from events.
- Occurrence time `at` is separate from insertion time `recordedAt`; cursor is
  `_id` (`after` query param or `Last-Event-ID`).
- Unified API under `/api/events`, `/api/events/:id`, `/api/events/stream`,
  `/api/logs`, `/api/commands`, `/api/commands/:id`, `/api/state`,
  `/api/state/:key`. Removed endpoints (`/api/bus/*`, `/api/config*`,
  `/api/os/state*`) return 404.
- Producer commands are fire-and-forget (`POST /api/commands` returns 202);
  results arrive as correlated events. No wait/lease/polling loops.

### SSE under `bin/msr`

qnode's HTTP shim buffers `res.write()` until `res.end()`, so `server/sse.mjs`
writes chunked HTTP/1.1 directly to the request socket under `bin/msr` and uses
the normal response stream under Node. Verify with:

```bash
curl -N -H 'Accept: text/event-stream' \
  'http://127.0.0.1:3000/api/events/stream?after=<event-id>'
```

### Offline behaviour

The client keeps an IndexedDB mirror of state and an outbox of pending writes.
Writes paint immediately and queue locally; replay is triggered by writes, the
browser `online` event, or returning to visibility. There are no retry timers
or polling loops. Personal/world data is served from local Mongo, so the shell
remains usable without internet.

The browser app uses the framing proxy (`:3001`) and offline library routes.
Resource loading (`POST /api/web/fetch`) and the stored `web-tokenize`,
`web-select` and `web-rewrite` lambdas are the start of the local pipeline; the
iframe stays as the fallback path. Removed: local-engine/remote browser path,
Warden/PM2 supervision, rclone/CDP
Google Photos scraping, Docker deployment files, and legacy duplicate bus APIs.
Existing personal Mongo collections (including legacy Photos session cookies
for thumbnails) are left untouched.

### Files, workspace and lambda tests

The Files app has two tabs. **Drive** lists `google_items` and previews the
local copy; **Workspace** edits text/code stored in `fs_nodes` (`/work` files
and `/fn` lambdas).

The Drive ingestor no longer keeps metadata only. Each cycle it:

- exports Google-native documents to a previewable format (Docs → text,
  Sheets → CSV, Slides → PDF, Drawings → PNG);
- downloads everything else with `alt=media`;
- writes the bytes to `/data/orbit-media/drive/<externalId>` — the stable Google
  Drive file id — and keeps `contentHash` as an integrity/change-detection
  field.

Folders, shortcuts and files over `DRIVE_MAX_BYTES` (default 25 MB) stay
metadata-only. `DRIVE_CONTENT_LIMIT` bounds downloads per cycle (default 500),
so the first pass over a large Drive spreads across sync cycles; rows without
`contentHash` are retried on the next cycle. Override the blob directory with
`ORBIT_DRIVE_CACHE`.

The file name is the Drive id, not a content hash. A Drive file has one stable
identity even when its bytes change; editing it overwrites its local copy, and
two Drive files with identical bytes stay two files. `contentHash` exists for
skip-unchanged and integrity checks, so there are no shared blobs to reference
count or garbage-collect. `npm run drive:migrate -- --prune` moves older
sha256-named copies to the stable layout.

Media and workspace routes:

- `GET /api/media/drive/:id` previews the stored copy (byte ranges supported;
  requires an unlocked shell); `?download=1` forces an attachment download.
- `POST /api/fs/import` copies a stored text Drive file into `/work` (a
  numbered copy is created if the name exists).
- `POST /api/code/test` saves source (optional), invokes the lambda, checks
  `expect` (`ok`, `status`, `contains`, `json`) and records the verdict in
  `code_tests`.
- `GET/POST /api/fn/:name` reads that lambda from Mongo and evaluates it in the
  server process. `call('/fn/name', request)` loads and evaluates another stored
  lambda the same way. No source is written to disk or executed with the
  filesystem in between.
- `POST /api/web/fetch` loads one or more resources through the Mongo cookie
  jar and SSRF guard and returns decoded text or base64 bytes. The seeded
  `web-tokenize`, `web-select` and `web-rewrite` lambdas are the browser's
  token/resource/HTML passes; each scans one flat list and only does one job.
- `GET /api/code/tests/summary?name=` returns pass rate, average duration,
  streak and the latest checks; `GET /api/code/tests` returns history.

The expectation evaluator is `lib/test-eval.js`; the UI shows the pass rate and
the per-check reason, so a failing lambda is diagnosable from the shell.

### Wiki term index

`wiki_articles` is the corpus (24.5M rows) and stays the source of truth. The
term index adds a smaller, addressable resolution on top of it:

- `wiki_vocab`: one row per distinct word token, `_id` is its integer id.
  Ids are assigned by frequency, so `the` is a one-byte varint and only the
  rarest tail ids pay a fourth byte.
- `wiki_doc_terms`: one row per article with the article as a varint stream of
  those ids (`n` tokens, `b` bytes). The prose is not copied.

The passes are `wiki-strip` (wikitext → prose) and `wiki-terms` (wikitext →
`{ plain, terms }`), stored as lambdas and editable in Functions. The worker
imports the same functions from `lib/wiki-terms.js`; there is no second
implementation.

Measured on 4,000 articles spread across the id space:

| Measure | Value |
| --- | --- |
| Wikitext | 15.6 MB |
| Term streams | 1.36 MB |
| Ratio | 11.4× smaller (3.8× against stripped prose) |
| Bytes per token | 1.68 (3-byte worst case for ids under 2^21) |
| Projected corpus | ~95 GB wikitext → ~8.3 GB streams |
| Throughput | ~470 articles/s, one process |

Run it bounded first; `--dry-run` reads and measures without writing:

```bash
bin/msr ingest/wiki-index.js --sample=20000 --limit=5000 --dry-run
bin/msr ingest/wiki-index.js --limit=5000      # write a measured slice
```

`deploy/jobs/world-wiki-index.nomad.hcl` is the continuous job (one cursor,
60-second idle re-check). It is a bulk job, so `npm run jobs:run` skips it; run
`nomad job run deploy/jobs/world-wiki-index.nomad.hcl` when you want it. The
worker is resumable and idempotent: a batch is written before its cursor moves,
re-running rewrites the same rows, and vocabulary ids are never renumbered.
This stage is a forward index only; an inverted term → article index is the
next layer, and is sized from the measured frequencies rather than guessed.

### Wiki constraints (what may follow what)

The term index answers "which document contains this word". The constraint
layer answers "what can come next", which is a much smaller question. It is
learned from the same corpus and stored in `wiki_invariants`:

- anchors are **phrases** (the previous two terms by default), because a single
  word almost never constrains its successor;
- a rule is `anchor -> type`, kept only when it clears a frequency floor, a
  precision floor and a **lift** over the corpus-wide type share — "followed by
  a word" is 94% of the corpus, so it is not a rule;
- types come from fixed closed sets (`country`, `color`, `element`, `month`)
  plus numeric shape (`year`, `number`), in `lib/wiki-sets.js`.

Measured on a 10,946-article strided sample (3.4M tokens, 158k terms): **62
rules**, median surviving branch **12** terms, weighted 36 — against a 158k
vocabulary, a 13,000× reduction in candidates. The learned rules are the date
and biography grammar:

```
actor died     -> year    100%  lift 45  branch 101
player born    -> year     99%  lift 45  branch 141
on march       -> number  100%  lift 52  branch  31   (days of the month)
on 15          -> month    99%  lift 139 branch  12   (months)
in march       -> year     93%  lift 40  branch  96   (years)
```

Nothing is added to the packed document stream: the anchor is already decoded,
so its constraint is free at read time. The rule set is a few hundred rows and
rebuilds in seconds:

```bash
bin/msr ingest/wiki-invariants.js          # write
bin/msr ingest/wiki-invariants.js --dry-run
```

A word that follows no known anchor is unconstrained, which is the honest
answer; the layer never guesses.

### Logs and troubleshooting

- Unified logs: `/api/logs` or `log.appended` events in `db.events`.
- `journal-forward` runs under Nomad and imports journald entries with source =
  unit or syslog identifier.
- MongoDB logs: `/var/log/mongodb/mongod.log`.
- Nomad logs: `journalctl -u nomad`, `nomad alloc logs <alloc> <task>`.
- If `raw_exec` tasks fail with `permission denied`, verify `/var/lib/nomad` is
  `0711` (`stat -c '%a' /var/lib/nomad`) and the tmpfiles override is installed.
- If Mongo reads over 16 KiB fail with `MongoNetworkError: connection closed`,
  run `node scripts/patch-mongodb.mjs` and restart the allocation.
