# Architecture

The shell is a local-first personal OS delivered primarily as static browser
code. The page owns its data and logic: IndexedDB is the durable store, a
browser-local router answers the same `/api/*` paths as the old server, a
service worker keeps the shell offline, and lambdas/files/events all run in
the page. Direct CDP WebSockets and an optional WebSocket bootstrap relay cover
external browser and network paths.

An optional Node + MongoDB bridge remains for the host-backed deployment and
for capabilities a page cannot provide itself (host radios, backlight, volume,
battery, Mongo-backed ingestion workers, the framing proxy). Everything the UI
shows still comes from local data; external services are only used by
ingestion and explicit network actions.

## Runtime and process ownership

There are two deployments:

**Static shell (primary).** `npm run build:static` copies `public/` and
`client/` verbatim (including the committed `public/icons.svg` icon sprite),
marks the page `<meta name="orbit-mode" content="static">`, and optionally
injects `<meta name="orbit-relay-url">`,
`<meta name="orbit-cdp-url">` and `<meta name="orbit-host-url">`.
An optional `orbit-host-url` loopback bridge receives `/api/system/*` and
`/api/network/*` requests from `client/lib/api-client.js`; `scripts/pi-host-bridge.mjs`
reuses the Node radio/system route handlers over TLS and proxies CDP at the
same origin for HTTPS-hosted deployments. `scripts/pi-kiosk.mjs` supervises
the bridge and a `cage`/Chromium kiosk on the Pi, disabling Chromium's Local
Network Access checks for the public-HTTPS-to-loopback bridge.
The result is plain static files (servable from any web root or GitHub Pages
subpath). There is no server process and no bundler. In this mode
`client/lib/api-client.js` routes every `/api/*` call to
`client/lib/static-api.js`, which reads/writes IndexedDB via
`client/lib/browser-db.js`:

- `browser-db.js`: IndexedDB `orbit-browser` (stores `kv`, `documents`,
  `events`, `fs_nodes`, `fs_revisions`), in-memory fallback, per-resource
  mutation locks.
- `browser-events.js`: append-only events, logs and fire-and-forget commands,
  with optional cross-tab `BroadcastChannel` fan-out. `bus-client.js` exposes it
  as the bus when static mode is active (no SSE).
- `browser-fs.js` / `browser-functions.js`: `/work` + `/fn` filesystem with
  revisions, trusted in-page lambda evaluation (`client/lib/lambda-eval.js`),
  recorded runs/tests in documents, and `invokeHttpFunction` for `/api/fn/*`
  and `system-client.js`.
- `browser-lambdas.js`: seeds built-in `web-*` and `wiki-*` lambdas into `/fn`
  using the same sources as Node (`client/lib/web-lambdas.js`,
  `client/lib/wiki-lambdas.js`); untouched seeds upgrade via `seededHash` and
  user edits win.
- `browser-web.js`, `browser-ingest.js`, `browser-camera.js`, `browser-tests.js`:
  saved logins and cookie metadata, ingestion state/catalog + direct GitHub
  token/device-flow operations, self-contained camera photos, and repository
  test-run history.
- `public/sw.js` + `client/lib/offline.js`: shell/media/push service worker,
  scope-relative so it works under a project subpath.

The pure Node/static shared implementations live under `client/lib/`
(`lambda-eval.js`, `test-eval.js`, `ingest-registry.js`, `wiki-terms.js`,
`web-lambdas.js`, `wiki-lambdas.js`); the corresponding files under `lib/` and
`ingest/` are thin Node re-export/seed shims.

**Node + MongoDB bridge (optional).** systemd (or the kiosk launcher) starts
`mongod` and the single Orbit Node process. Node runs the legacy Mongo/SSE API,
the framing proxy, optional host bridges, tests, and on-demand ingestions. It
is runnable directly with `npm start` (or `node server/server.mjs`) on
`127.0.0.1:3000` (API/UI shell) and `127.0.0.1:3001` (web framing proxy).
There is no Nomad, no container runtime, and no second supervisor.

**Transports available to page code.** `client/lib/cdp.js` talks Chrome DevTools
Protocol directly (HTTP `/json/version` + `/json/list` discovery, JSON
WebSocket commands, `evaluate`). `client/lib/relay.js` talks the `ws-bridge`
protocol (`{cmd:"ping"}`/`{event:"pong"}`, `{host,port}`/`{event:"open"}` then
raw tunnel bytes) and provides `openRelayTunnel`, `relayHttp` and `relayPing`.
`client/lib/transport.js` is the page-facing wrapper: it runs CDP and relay
calls in the module worker `client/workers/transport-worker.js` so sockets stay
off the UI thread, and falls back to the same functions in-page when `Worker`
is unavailable. The Browser app uses `transportConfig()` / `cdpTargets()` /
`evaluateCdp()` in direct mode to autofill a matching CDP page target.
The built-in relay default is `ws://172.245.67.49:9002` (Tor SOCKS bridge) and
the default direct CDP endpoint is `http://127.0.0.1:9222` (override with
`ORBIT_CDP_URL` at build time). An HTTPS-hosted shell cannot open `ws://` or
`http://`; build with `ORBIT_RELAY_URL=wss://…` and `ORBIT_CDP_URL=https://…`
at TLS-terminated endpoints (the clients report `INSECURE_RELAY` /
`INSECURE_CDP` otherwise).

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

In the static shell these host routes return explicit `503 STATIC` errors
rather than pretending to control hardware; passkeys and the Google OAuth
callback do the same. GitHub tokens, device-flow sign-in (with a saved OAuth
app client id) and ingestion state work directly in the browser; Node mode can
also create its GitHub OAuth app from the Browser session.

Node ingest workers (`ingest/google-runner.js`, `ingest/github-runner.js`,
`ingest/journal-forward.mjs`, `ingest/wiki-index.js`) are plain scripts run
on demand from the Accounts UI or a shell when the Node bridge is present. In
static mode `runIngestion` queues a `command.requested` event in IndexedDB for a
browser worker instead of spawning a host process.

In the browser, `public/sw.js` is the offline shell/cache + Web Push service
worker, while `client/workers/transport-worker.js` is a dedicated module worker
hosting direct CDP and relay sockets. Service workers do not expose WebSocket in
all browsers, so long-lived protocol connections use the dedicated worker;
queued IndexedDB commands remain available for any future browser worker to
consume.

## Database

In the static shell the database boundary is `client/lib/browser-db.js`
(IndexedDB `orbit-browser`). Documents in the `documents` store carry a
`collection` field (`messages`, `contacts`, `photos`, `files`, `secrets`,
`secrets`-backed vault, `code_runs`, `code_tests`, `test_runs`, `test_cases`,
etc.) and the same public JSON shapes as the Node data routes. Sensitive list
responses redact `value`/`secret`/`password`; `/api/vault/:id/reveal` returns
the full secret object only for that request.

In Node mode `lib/mongo.server.js` is the only database boundary. It uses the
official `mongodb` driver and exposes one database (`MONGODB_DB`, default `db`),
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

All JSON over HTTP on `HOST:PORT` (default `127.0.0.1:3000`). In static mode
`static-api.js` answers these same paths in-process; routes marked “bridge”
require the Node process and return `503 STATIC` otherwise.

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
| `/api/media/drive/:id` | `GET`, `HEAD` | Preview/download a stored Drive copy (unlocked session); byte ranges and `?download=1` (bridge) |
| `/api/fs/import` | `POST` | Copy a stored text Drive file into the workspace (static: from browser `files` docs) |
| `/api/fn/:name` | `GET`, `POST` | Read a stored lambda and evaluate it in-process (Node or browser) |
| `/api/fn/wiki-strip`, `/api/fn/wiki-terms` | `GET`, `POST` | Seeded wiki passes: prose, or `{ plain, terms }` |
| `/api/web/config` | `GET` | Search URL and proxy port (`proxy:false, direct:true` in static mode) |
| `/api/web/fetch` | `POST` | Load resources with the cookie jar and SSRF guard (shell origin only, bridge) |
| `/api/web/p/<base64url(origin)>/...` | `GET`, `HEAD`, `POST` | Framed page through the proxy origin (bridge; `503 STATIC` in static mode) |
| `/api/browser/state`, `/api/browser/logins[/:id]`, `/api/browser/cookies/clear` | `GET`, `POST`, `DELETE` | Browser login metadata, cookie counts/clearing and login capture |
| `/api/ingest`, `/api/ingest/catalog`, `/api/ingest/sources/:id/*`, `/api/ingest/accounts/*` | `GET`, `POST` | Ingestion state/catalog, toggles, queued runs, GitHub/Google account actions |
| `/api/camera/captures` | `POST` | Store a camera capture as a self-contained photo (static) or media row (bridge) |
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

`server/sse.mjs` writes chunked HTTP/1.1 directly to the socket using
`ServerResponse` streaming under Node. The static shell replaces SSE with the
in-process browser bus (`browser-events.js` + optional `BroadcastChannel`);
`GET /api/events/stream` returns `503 STATIC`.

## Client and offline behaviour

- `client/lib/bus-client.js`: one SSE connection in Node mode, parsing
  `hello`/`event`/`data`; in static mode it exposes `browser-events.js` as an
  always-connected in-process bus.
- `client/lib/data-client.js`: REST helpers for `/api/state`, `/api/events`,
  `/api/commands`, and data routes. `client/lib/api-client.js` routes them to
  `static-api.js` in static mode and over HTTP otherwise.
- `client/lib/store.js` + `client/lib/local-db.js`: IndexedDB mirror of state
  for instant offline paint and an outbox of pending state writes in Node mode.
  Writes paint locally and queue; replay is triggered only by writes, the
  browser `online` event, or returning to visibility. There is no retry
  timer/polling loop. In static mode IndexedDB is already the source of truth.
  Durable shell preferences include the dragged/resized `floating-layout`
  geometry, issue tracker and progress goal lists, and connect to the UI
  through `mongoAtom`; there is no `localStorage` layout copy after the
  one-time legacy migration. Floating tiles autosave drag/resize/zoom on
  release and expose an explicit Save button that writes the same atom.
- `client/lib/idb-explorer.js` + `client/apps/idb-explorer.js`: the read-only
  IndexedDB explorer mounted under Settings → Storage. It enumerates
  `orbit-browser` and `orbit-local` object stores and records through the same
  connections as the runtime, including counts, key paths, filtering and JSON
  detail. `client/lib/progress.js` is the single progress percentage/aggregate
  helper for issue and goal trackers.
- `client/lib/omnibar-timeline.js`: pure reducer for the omnibar's live
  reasoning/tool/text timeline. `lib/opencode.server.js` subscribes to the
  OpenCode event stream, `server/routes/assistant.mjs` relays reasoning, tool
  and text updates as `timeline` SSE frames, and the reducer upserts entries,
  bounds persisted history and settles interrupted tools. It also groups
  consecutive tool entries and summarizes their status for the omnibar's
  collapsible tool runs; thought blocks render as collapsible five-line
  scrollable reasoning entries. The home tracker
  widgets in `client/os-shell.js` read the `client/stores/trackers.js` atoms and
  list issue/goal rows directly, with `client/lib/progress.js` supplying the
  shared percentages.
- `client/lib/omnibar-contexts.js`: pure ordering/fallback helper for the
  omnibar context rail. The omnibar mounts assistant and app panes in one
  container and switches their visibility with the chat heads at the bottom of
  its layer; recent app ids come from `client/os-shell.js`, while the busy
  label is rendered in the rail instead of the thread.
- The browser app uses the Node framing proxy (`:3001`) when `/api/web/config`
  reports `proxy: true`. In static mode it loads sites directly in a sandboxed
  same-origin-allowed iframe (`proxy: false`) and uses direct CDP autofill when
  `ORBIT_CDP_URL` is configured; cross-site `X-Frame-Options` policies still
  apply.
- Icons are a single committed SVG sprite at `public/icons.svg`, built from the
  vendored Tabler catalog and pinned list (`ingest/icons/*`) with
  `npm run icons:build`. Both the Node bridge (`public/`) and the static build
  serve the same file; the service worker caches it for offline boots.
- `client/globe-wallpaper.js` + `client/lib/earth-tiles.js`: the home wallpaper
  ray-sphere shader samples bundled NASA Earth textures from `public/textures/`
  and progressively overlays keyless Esri World Imagery tiles (whole-world z2
  then z3 stitched into a Web Mercator canvas) when online, with attribution,
  exponential retry on `online`/visibility, bundled-texture fallback when
  blocked/offline, bundled-only preview, and a CSS fallback when WebGL fails.
  `public/sw.js` precaches `textures/` alongside `client/`.
- `client/lib/planet-view.js`: shared globe bounds/normalization for the
  `earth-brightness`, `earth-spin` and `earth-view` settings atoms (default
  55% brightness, optional auto-spin, drag yaw/pitch, zoom 0.78–1.45). The
  shader dims the planet while the omnibar conversation is open; drag/wheel/
  pinch interaction and the home planet controls update the same durable
  atoms, and Settings → Wallpaper & style exposes brightness, spin, zoom and
  reset alongside the live preview.
- The Console app (`client/apps/console.js`) evaluates JavaScript directly in
  the shell's window context via `client/lib/console-eval.js`, capturing
  `console` output, return values and errors with top-level `await` support.
  `client/lib/orbit-tools.js` installs `window.orbit` at boot for Console and
  DevTools: validated settings/apps/omnibar/UI/device tools, `state.snapshot()`,
  CDP `screenshot()` with explicit failure messages, and `chain()`/`run()` for
  sequential actions in one call.
- Personal data, world data, caches, and UI state live in browser IndexedDB in
  static mode and in local Mongo in Node mode, so the shell remains useful when
  the internet drops.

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

## Legacy qnode compatibility

The `bin/msr` qnode/QuickJS launcher has been removed; the Node bridge and tests
run under Node.js. `scripts/patch-mongodb.mjs` (run by `postinstall`) remains
for older installs: it idempotently stops the MongoDB driver's
`SizedMessageTransform` from treating `Transform.push()` backpressure as fatal
for documents over 16 KiB, and is harmless under Node. Media responses still
buffer bytes and call `res.end(bytes)` with range handling, which also avoids
stream-lifetime differences across runtimes.

## Tests

`test/harness.mjs` is a small self-contained replacement for `node:test`.

```bash
npm test          # node test/run.mjs
```

`test/run.mjs` runs one test file per child process and receives a single JSON
result line over stdout, so nothing is written to disk. Per-file processes are
required for isolation: the Mongo wrapper caches its database and `offline.test`
replaces global `fetch`. Cases and verdicts are persisted in `test_runs` /
`test_cases` (bounded to recent history) and exposed through:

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
  return 404. The SSE client is a raw `net` reader so it can observe streamed
  chunks without buffering the whole response.
- `test/offline.test.mjs`: IndexedDB store paint/outbox/flush with
  `fake-indexeddb`, including offline writes and recovery.
- `test/test-runs.test.mjs`: run/case persistence, filters and summary trends.
- `test/workspace.test.mjs`: expectation evaluator, Drive row normalization and
  stable Drive-id paths.
- `test/static-api.test.mjs`: browser-local `/api/*` parity using
  `fake-indexeddb` and no MongoDB.
- `test/static-transport.test.mjs`: direct CDP discovery/evaluate, the
  `ws-bridge` ping/tunnel/relay HTTP contract, transport fallback and HTTPS
  mixed-content errors against local test servers.

Lambda verdicts are separate: `POST /api/code/test` evaluates source in the
server process (or the page in static mode) and records `code_tests` under
`/api/code/tests*`.

## Removed components

- `bin/msr` (legacy qnode/QuickJS launcher), its `test:msr` script, and the
  Nomad/container deployment path.
- Custom Mongo wire driver, separate `orbit` database, `lib/bus.server.js`,
  duplicate bus/observability/config routes.
- `lib/quickjs.runner.js`: lambdas no longer get a temp directory, materialized
  source or a spawned runtime per call. `client/lib/lambda-eval.js` (shared
  with Node) evaluates stored source in-process.
- Warden supervisor (`ingest/warden`), PM2 references, stale Mongo
  `services`/`tasks` supervision docs, rclone/CDP Google Photos ingestion and
  container-based deployment files.
- Polling/retry loops, command wait/fallback paths, leases, and mutable command
  status docs.
