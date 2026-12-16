# Architecture

The shell is a local-first personal OS: one MongoDB database (`db`), one
append-only event log (`db.events`), REST + SSE JSON over HTTP, and an in-house
browser/framing proxy. Everything the UI shows comes from local data; external
services are only used by background ingestion workers.

## Runtime and process ownership

- **systemd / kiosk launcher** starts the host services: `mongod` and the
  single Orbit Node process.
- **Node.js** runs the server, the framing proxy, the test suite and on-demand
  ingestions. `bin/msr` (qnode/QuickJS) remains only as a legacy launcher.
- There is no Nomad, no container runtime, and no second supervisor.
- The server is runnable directly: `npm start` (or
  `node server/server.mjs`). It listens on `127.0.0.1:3000` (API/UI shell) and
  `127.0.0.1:3001` (web framing proxy).

### Host bridge (the only host-specific API surface)

The browser owns everything it can do natively (WebRTC media, WebAuthn
passkeys, Web Bluetooth, IndexedDB/OPFS, fetch/WebSocket/CDP from page code).
The server keeps only the capabilities a page cannot reach:

| Route | Implementation |
| --- | --- |
| `/api/network/*` | `lib/network-system.server.js` (`iwctl` + `bluetoothctl`) |
| `/api/system/brightness` | `lib/system-core.mjs` (logind D-Bus, then sysfs) |
| `/api/system/volume` | `server/routes/system.mjs` (`pactl` or `wpctl`) |
| `/api/system` | `lib/system-core.mjs` (`/proc`, `/sys`, UPower fallback) |

Removed host bridges and their clients: Terminal PTY/SSH
(`/api/terminal/*`), Docker and containerd sockets (`/api/docker/*`,
`/api/containerd/*`), raw TCP tunneling (`/api/net/socket`, `/api/net/config`),
keyboard layout switching (`/api/input/keyboard`), hardware inventory
(`/api/system/hardware`), fprintd/orbitd fingerprint unlock
(`/api/auth/fingerprint/*`), and the Nomad job specs under `deploy/`.

Workers (`ingest/google-runner.js`, `ingest/github-runner.js`,
`ingest/journal-forward.mjs`, `ingest/wiki-index.js`) are plain Node scripts run
on demand from the Accounts UI or a shell. The intended next step is to run
ingestion in browser workers (postMessage + CDP) with config/code in IndexedDB
and move the filesystem layer there too.

## Database

`lib/mongo.server.js` is the only database boundary. It uses the official
`mongodb` driver and exposes one database (`MONGODB_DB`, default `db`),
`createMongoClient()`, `getDb()`/`getDataDb()` aliases, `COLLECTIONS`,
`ObjectId`, and idempotent schema/index setup (`ensureSchema()`). Existing
personal collections are preserved; schema setup adds indexes and collections
without deleting data.

Mongo must run as a replica set (`rs0`) because the server subscribes to
change streams.

### Append-only event log

`db.events` is the source of truth for events, logs, commands, and progress.
Every event document has:

- `_id`: time-based ObjectId, used as the replay/subscription cursor (`after`
  / `Last-Event-ID`).
- `type`: dotted event name (`state.set`, `log.appended`, `command.requested`, ...).
- `source`: producer identifier.
- `at`: normalized ISO time the fact occurred (producer supplied).
- `recordedAt`: insertion time in Mongo, kept separate from `at`.
- `payload`: JSON value (`{}` default).
- optional `subject`, `correlationId`, `causationId`, `idempotencyKey`.

`lib/events.mjs` provides `appendEvent`, `emit` (compatibility alias), `getEvent`,
`listEvents`, `log`, and `recentLogs`. Events are never updated or deleted;
corrections are new events. Duplicate producers can pass `idempotencyKey`
(unique per source) and receive the original event without inserting a second
row.

### Projections and state

State and read models are derived from events:

- `state.set` / `state.deleted` events project into `os_state` via
  `lib/projections.mjs`. Legacy `os_state` rows without `eventId` are migrated
  once at startup by `migrateLegacyState()`. `rebuildProjections()` can rebuild
  the projection by replaying the log.
- `lib/state.server.js` exposes `getState`, `listState`, `setState`,
  `deleteState`.
- Expensive data views keep small process-local caches invalidated by the data
  collection change stream (not by polling).

### Commands

Commands are fire-and-forget producer events:

1. Producer appends `command.requested` with `correlationId` and returns `202`.
2. Consumer does the work and appends `command.completed` or `command.failed`
   with the same `correlationId` (optional `causationId`).
3. `GET /api/commands/:id` derives status by reading correlated events.

There is no lease, claim, retry loop, or synchronous wait. If a request times
out the client may request again; consumers are idempotent where needed.

### Logs

Logs are `log.appended` events in `db.events`
(`payload: { level, message, data }`). `journal-forward` imports journald;
application code uses `log()`/`emit()`. There is no separate `orbit` database
or legacy `db.logs` writer.

## HTTP API

All JSON over HTTP on `HOST:PORT` (default `127.0.0.1:3000`):

| Endpoint | Methods | Purpose |
| --- | --- | --- |
| `/api/events` | `GET`, `POST` | List events (`after`, `limit`, `type`, `subject`, `source`, `correlationId`) or append one |
| `/api/events/:id` | `GET` | Fetch a single event |
| `/api/events/stream` | `GET` (SSE) | Replay from `after`/`Last-Event-ID` and stream live events |
| `/api/logs` | `GET` | Recent `log.appended` events (`limit`, `level`, `source`) |
| `/api/commands` | `GET`, `POST` | List commands or append `command.requested` |
| `/api/commands/:id` | `GET` | Derived command status/result |
| `/api/state` | `GET` | All state values (`prefix` optional) |
| `/api/state/:key` | `GET`, `PUT`/`POST` | Read or append a state write |
| `/api/state/:key` | `DELETE` | Not exposed over HTTP; deletions use `deleteState` server-side |
| `/api/media/drive/:id` | `GET`, `HEAD` | Preview/download a stored Drive copy (unlocked session); byte ranges and `?download=1` |
| `/api/fs/import` | `POST` | Copy a stored text Drive file into the workspace |
| `/api/fn/:name` | `GET`, `POST` | Read a stored lambda and evaluate it in-process |
| `/api/fn/wiki-strip`, `/api/fn/wiki-terms` | `GET`, `POST` | Seeded wiki passes: prose, or `{ plain, terms }` |
| `/api/web/config` | `GET` | Search URL and proxy port |
| `/api/web/fetch` | `POST` | Load resources with the cookie jar and SSRF guard (shell origin only) |
| `/api/web/p/<base64url(origin)>/...` | `GET`, `HEAD`, `POST` | Framed page through the proxy origin |
| `/api/code/test` | `POST` | Save (optional), invoke and record a lambda test verdict |
| `/api/code/tests` | `GET` | Test history (`name`, `limit`) |
| `/api/code/tests/summary` | `GET` | Pass rate, streak, average duration and latest checks |
| `/api/tests/summary` | `GET` | Repository suite run totals, pass rate, streak |
| `/api/tests/runs` | `GET` | Recent suite runs (`limit`, `ok`) |
| `/api/tests/runs/:id` | `GET` | One suite run with per-case verdicts |

Removed duplicate/legacy endpoints return 404: `/api/bus/*`, `/api/config`,
`/api/config/*`, `/api/os/state`, `/api/os/state/*`.

### SSE

`GET /api/events/stream` opens `text/event-stream` and sends:

- `hello`: `{ now, device }` snapshot at connect.
- `event`: serialized event-log rows with `id:` set to the event id. If a
  cursor (`after` or `Last-Event-ID`) is supplied, historical rows replay in
  `_id` order while live inserts are buffered and merged without duplicates.
  Without a cursor it streams live inserts from the change stream.
- `data`: `{ collection, operation, id, service, at }` notifications for
  personal-data collection changes (also drives cache invalidation).
- comment heartbeat (`: ping`) every 15 seconds.

`server/sse.mjs` writes chunked HTTP/1.1 directly to the socket under `bin/msr`
(because qnode's HTTP shim buffers `res.write()` until `res.end()`), and uses
normal `ServerResponse` streaming under Node.

## Client and offline behaviour

- `client/lib/bus-client.js`: one SSE connection, parses `hello`/`event`/`data`.
- `client/lib/data-client.js`: REST helpers for `/api/state`, `/api/events`,
  `/api/commands`, and data routes.
- `client/lib/store.js` + `client/lib/local-db.js`: IndexedDB mirror of state
  for instant offline paint and an outbox of pending state writes. Writes paint
  locally and queue; replay is triggered only by writes, the browser `online`
  event, or returning to visibility. There is no retry timer/polling loop.
- The browser app is the in-shell framing proxy (`:3001`) with offline library
  routes. The old local-engine/remote browser path and CDP/rclone Google Photos
  automation were removed; existing personal data (including legacy Photos
  session cookies used for thumbnails) is left intact.
- Icons are a Mongo-backed sprite (`db.icons`, `/api/icons.svg`). Seed the
  catalog from the vendored Tabler JSON with `npm run icons:import`; the
  pinned set lives in `ingest/icons/pinned.json`.
- Personal data, world data, caches, and UI state all live in local Mongo, so
  the shell remains useful when the internet drops.

## Background workers

- `github-runner.js`: runs in `discover` or `fetch` mode over the same Mongo
  collections; pure-JS git smart-HTTP/pack parsing (`ingest/git/`) without a
  `git` binary. Token comes from `db.secrets.github_token`. Accounts →
  GitHub creates the OAuth app from the Browser session on first use (device
  flow, expiry off) and stores a non-expiring token.
- `world/wiki-enrich.js`: four contiguous ID-range shards with cursors in
  `ingest_state`; idempotent upserts keyed by content hash.
- `world/gmail-enrich.js`: converts stored Gmail `google_items` into world
  documents/events.
- `google-runner.js`: runs enabled Google ingestors on a sleep cycle; pauses
  at startup if credentials are missing rather than spinning with errors.

Worker state/status documents remain simple Mongo records; the unified event
log records commands and logs.

## Files workspace and lambda tests

`fs_nodes` is the editable text/code store. `/work` holds ordinary files
(1 MB text cap, revisions, revert) and `/fn` holds lambdas; both are the same
collection and HTTP surface (`/api/fs`). Lambdas stay small, composable
functions rather than a repo-wide edit model: a change touches one node and is
recorded as one revision.

A request names a lambda (`/api/fn/<name>`, or `POST /api/code/test` with
`name`). The server reads the source from `fs_nodes`, evaluates it with
`new Function` in the running process, and returns the normalized response.
Nothing is materialized to a temporary directory and no runtime is spawned per
call. Lambdas are therefore trusted code: they can use the server's globals
(`fetch`, `URL`, `Buffer`, ...), and they must be self-contained (no `import`
or `require`). `call('/fn/name', request)` reads and evaluates another stored
lambda in the same process, up to a fixed depth, and returns the same
`{ status, headers, body, ok }` shape. The trace is stored on the run.

### Web pipeline

The browser's local pipeline is a chain of single-job passes, not a recursive
parser and not a DOM. A document becomes a flat token list once; every later
pass scans that list, keeps the candidates it understands and drops the rest:

- `web-tokenize` (`lib/web-lambdas.js`): bytes-as-text to flat tokens
  (`open`/`close`/`text`/`comment`/`doctype`), with script/style bodies kept
  whole. `parent` is an index, `depth` is a number; nothing is repaired.
- `web-select`: tokens to absolute, deduped resource candidates by kind
  (stylesheets, scripts, images, media, frames, links, forms, inline styles).
- `web-rewrite`: tokens to transformed HTML (drop `<base>`, CSP and refresh
  metas, normalize charset, inject one base and one viewport). The bridge
  script is added by the proxy after this pass because it is shell policy.

Each pass is stored in `fs_nodes` and callable as `/api/fn/<name>`; a pass may
call the next with `call('/fn/web-tokenize', …)`. Seeds are installed at boot
and on the first `/api/fn/web-*` call. Only an untouched seed is upgraded: if
`props.seededHash` no longer matches the node, the user's edit wins.

`POST /api/web/fetch` is the only stage that touches the network. It accepts
`{ url | urls, method, headers, maxBytes, concurrency }`, runs through the
Mongo cookie jar and SSRF guard, and returns decoded text (or base64 bytes)
plus status, content type and charset. It is available on the shell origin
only; the proxied-page origin cannot call it. The proxy's page path now calls
`web-rewrite` instead of a regex rewriter. Page loads pass `record: false` so
they do not fill lambda run history.

Drive originals are treated as immutable inputs. The ingestor writes file bytes
to a Drive-id store (`lib/drive-blobs.server.js`, default
`/data/orbit-media/drive/<externalId>`) and stores the pointer fields on
`google_items`. `contentHash` is an integrity/change-detection field, not an
identity: editing a Drive file overwrites its one local copy, and identical
bytes in two Drive files remain two files. That removes the reference counting
and garbage collection a content-addressed store needs, without losing dedupe
at the only place it mattered (skip-unchanged). The Files app previews that copy
through `/api/media/drive/:id`; “Edit a copy” imports the text into `/work` with
`POST /api/fs/import`, leaving the Drive original untouched.

Tests are recorded runs, not a second source of truth:

- `runFunctionTest` in `lib/code.server.js` optionally saves source with
  optimistic concurrency, invokes the lambda, evaluates `expect` with
  `lib/test-eval.js`, and appends a verdict to `code_tests`.
- `expect` supports `ok`, `status`, `contains` and structural `json` matching.
  With no expectation, HTTP < 400 passes.
- `testSummary` reports total/passed/pass rate, average duration, the current
  passing streak and the latest checks, so progress is measurable over HTTP
  while iterating in the Files or Functions app.

### Wiki term index

The wiki index is the first resolution layer above the raw dump. It is derived
state, rebuildable from `wiki_articles`, and deliberately not a second corpus:

- `lib/wiki-terms.js` has two self-contained passes. `stripWiki` scans wikitext
  forward with depth counters for templates, tables and links and emits prose
  with line structure; `tokenizePlain` lowercases and scans letter/digit runs,
  keeping an internal apostrophe or hyphen. Neither recurses, and both are
  serialized into `/fn/wiki-strip` and `/fn/wiki-terms`.
- `lib/varint.js` packs ids. Vocabulary ids are ordered by frequency, so common
  terms cost one byte; 2^21 ids fit in three bytes and the vocabulary ceiling
  is 2^24. Posting deltas use the same codec.
- `ingest/wiki-index.js` builds `wiki_vocab` (`_id`, term, sample `df`/`n`) and
  `wiki_doc_terms` (`_id` = article id, token count, byte count, varint stream).
  Vocabulary sampling probes contiguous runs spread across the id space instead
  of scanning a prefix, because early ids are unrepresentative.
- The cursor lives in `ingest_state` (`wiki.index`). Batches are written before
  the cursor moves; upserts are keyed by article id; existing vocabulary ids are
  never reassigned. A crash replays one batch.
- Seed upgrades share `lib/lambda-seed.js`, so web and wiki passes use the same
  "untouched seed upgrades, user edit wins" rule.

Measured on 4,000 strided articles: 15.6 MB wikitext → 1.36 MB of streams
(11.4x), 1.68 bytes per token, ~470 articles/s. The projected full corpus is
~8.3 GB of streams against ~95 GB of wikitext. Inverted postings are the next
layer; this stage stops at a forward index because the postings write volume is
the part that has to be sized from real document frequencies first.

### Wiki constraints

`wiki_invariants` is the third resolution layer: words, then compounds, then
"what may follow this phrase". It is deliberately not part of the packed stream.

- `lib/wiki-sets.js` defines closed types: the ~190 country names, ~30 colours,
  118 elements (plus spelling aliases), 12 months, and the numeric shapes
  `year` (1000-2100) and `number`.
- `lib/wiki-invariants.js` counts `anchor -> type` transitions over a sample,
  then keeps only rules that clear `minCount`, `minPrecision` and `minLift`.
  The lift gate is what separates a constraint from the baseline: 94% of terms
  are type `word`, so "followed by a word" has lift ~1 and is rejected however
  precise it looks.
- Anchors are phrases (width 2 by default). Single-word anchors produced exactly
  one rule on a 12k sample and it was markup residue; two-word anchors produce
  the date and biography grammar at 93-100% precision.
- Counting is two-pass when a frequency floor is set. A 12k slice yields ~1.3M
  distinct two-word anchors; materialising member sets for all of them needs
  gigabytes, so pass one counts strings and pass two keeps members only for
  anchors that can still become rules.
- `ingest/wiki-invariants.js` samples across the id space (not an id-ordered
  prefix, which is 15x the corpus average article length), replaces the rule
  set wholesale, and records the run in `ingest_state`.

Measured: 62 rules, median branch 12 terms (weighted 36) against a 158k-term
vocabulary. Every rule is typed (`month` 31, `number` 17, `year` 14).

What the measurements say about compression, so it is not re-litigated later:
frequency-ranked varint ids cost 1.73 bytes/token on held-out articles against
a 1.42-byte unigram entropy floor. Compounds only help when the compound id is
narrower than its parts, which caps the gain at 1-3% while growing the
vocabulary up to 50%. Encoding a category *and* a member is strictly worse
(you pay twice; `H(w) = H(cat) + H(w|cat)`). Categories pay as constraints and
prediction, not as bytes; the remaining byte win (~15-18%) needs bit-level
entropy coding, which costs random access into the stream.

## qnode compatibility patch

`bin/msr` uses qnode, whose `Transform.push()` reports backpressure for buffers
larger than 16 KiB even with a flowing data listener. The official MongoDB
driver's `SizedMessageTransform` treats that as fatal, so any Mongo document
over ~16 KiB failed with `MongoNetworkError: connection closed`.
`scripts/patch-mongodb.mjs` (run by `postinstall`) idempotently makes that push
non-fatal; it is also correct under Node.js.

Two other qnode differences are load-bearing:

- Media responses must buffer: `createReadStream(...).pipe(res)` never ends
  the response under `bin/msr`. `server/routes/data.mjs` reads the file and
  calls `res.end(bytes)` (with `content-length`/range handling in the route).
- qnode evaluates modules in a shared top-level scope, so a later module's
  generic helper (`createHash`, `sha256`) can overwrite another module's
  binding, including an imported one. Keep top-level helpers module-prefixed
  (`fsCreateHash`, `codeStoreSha256`, …) instead of redeclaring common names.

## Tests

`test/harness.mjs` is a small in-repo replacement for `node:test`; qnode does
not provide that module, and the suite should report into MongoDB rather than
only to a terminal.

```bash
npm test          # node test/run.mjs
npm run test:msr  # bin/msr test/run.mjs
```

`test/run.mjs` runs one test file per child process and receives a single JSON
result line over stdout, so nothing is written to disk. Per-file processes are
required for isolation: the Mongo wrapper caches its database, `offline.test`
replaces global `fetch`, and qnode evaluates top-level module declarations in a
shared scope. Cases and verdicts are persisted in `test_runs` / `test_cases`
(bounded to recent history) and exposed through:

| Route | Method | Purpose |
| --- | --- | --- |
| `/api/tests/summary` | `GET` | Run totals, pass rate, streak, latest run |
| `/api/tests/runs` | `GET` | Recent runs (`limit`, `ok`) |
| `/api/tests/runs/:id` | `GET` | One run with per-case errors |

The write can be skipped with `--no-record`. Test databases stay throwaway
`MONGODB_DB` databases; only the additive run history lands in the configured
database (default `db`).

Suites:

- `test/core.test.mjs`: event append/ordering/timestamps/idempotency,
  projections/state, commands, logs, errors.
- `test/http-sse.test.mjs`: REST endpoints, SSE hello/replay/live/cursor
  ordering, state/logs/commands, Drive import, lambda tests, removed endpoints
  return 404. The SSE client is a raw `net` reader because qnode's `fetch`
  resolves headers but never exposes the response body.
- `test/offline.test.mjs`: IndexedDB store paint/outbox/flush with
  `fake-indexeddb`, including offline writes and recovery.
- `test/test-runs.test.mjs`: run/case persistence, filters and summary trends.
- `test/workspace.test.mjs`: expectation evaluator, Drive row normalization and
  stable Drive-id paths.

Lambda verdicts are separate: `POST /api/code/test` evaluates source in the
server process and records `code_tests` under `/api/code/tests*`.

## Removed components

- Custom Mongo wire driver, separate `orbit` database, `lib/bus.server.js`,
  duplicate bus/observability/config routes.
- `lib/quickjs.runner.js`: lambdas no longer get a temp directory, materialized
  source or a spawned runtime per call. `lib/lambda-eval.js` evaluates stored
  source in-process.
- Warden supervisor (`ingest/warden`), PM2 references, stale Mongo
  `services`/`tasks` supervision docs, rclone/CDP Google Photos ingestion and
  container-based deployment files.
- Polling/retry loops, command wait/fallback paths, leases, and mutable command
  status docs.
