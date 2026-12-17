# Mobile OS Shell

A personal, local-first mobile OS shell that runs mostly as static browser
code. The page owns its data and logic: state, events, files, lambdas, saved
logins and browser activity live in IndexedDB, `/api/*` requests are answered
in-process by a browser-local router, and a service worker keeps the shell
available offline. Direct CDP connections and a WebSocket bootstrap relay cover
the cases that need a separate browser or remote network path.

An optional Node + MongoDB bridge remains in the repository for the older
host-backed deployment and for the few host-only capabilities a page cannot
provide itself (Wi-Fi/Bluetooth radios, backlight, sink volume, battery).

See `ARCHITECTURE.md` for the design and API reference, and `GOALS.md` for the
product goals.

## Static browser build

The primary deployment is a plain static tree with no bundler:

```bash
npm install
npm run build:static            # writes dist/
# or: node scripts/build-static.mjs /path/to/site
# or: STATIC_OUT_DIR=site npm run build:static
```

The script copies `public/` and `client/` verbatim (including the committed
`public/icons.svg` sprite), injects
`<meta name="orbit-mode" content="static">` into the entry HTML, and
writes `.nojekyll` so the output can be served as-is (including from GitHub
Pages project subpaths). It refuses to overwrite the repository root,
`public/`, or `client/`. The icon sprite is rebuilt from the vendored Tabler
catalog and pinned list with `npm run icons:build`.

Optional relay, CDP and host bridge configuration:

```bash
ORBIT_RELAY_URL=wss://relay.example \
ORBIT_CDP_URL=https://cdp.example \
ORBIT_HOST_URL=https://localhost:8443 \
  npm run build:static
```

Those inject `<meta name="orbit-relay-url" content="...">`,
`<meta name="orbit-cdp-url" content="...">` and
`<meta name="orbit-host-url" content="...">`. `orbit-host-url` points the
static shell's `/api/system/*` and `/api/network/*` calls (Wi-Fi/Bluetooth,
brightness, volume) at a loopback HTTPS bridge; `scripts/pi-host-bridge.mjs`
is the Raspberry Pi kiosk implementation, serving those routes and proxying
Chromium CDP under the same TLS origin so an HTTPS page avoids mixed content
and Private Network Access blocks. `scripts/pi-kiosk.mjs` is the Pi tty1
supervisor: it keeps that bridge running, waits for a valid clock and reachable
Pages host, then launches `cage` + Chromium with CDP on loopback and retries
with the software renderer after fast GPU/DRM failures. It also sets
`XCURSOR_THEME=capitaine-cursors-dark` (override or install the theme as
needed); the shell's own mouse cursors are committed PNG/SVG assets under
`public/cursors/` and referenced by `public/elements.css`.

Raspberry Pi kiosk notes (7" 800x480 DSI touch display, Alpine):

- Add `dtoverlay=vc4-kms-dsi-7inch` under `[pi4]` in boot `usercfg.txt` for
  DSI output (prevents the rainbow screen).
- Cage/Chromium need udev input tags: use `eudev` + `xwayland`, remove `mdev`
  from `sysinit`, and enable the udev OpenRC services.
- Wi-Fi power toggling uses `rfkill block/unblock wlan` before falling back to
  `iwctl adapter ... Powered`, because turning the iwd adapter off can crash
  iwd on brcmfmac. After unblocking, the bridge reconnects to the strongest
  visible saved network. Keep `/usr/share/dbus-1/system-services/net.connman.iwd.service`
  `Exec` pointed at `/usr/libexec/iwd` and keep
  `/usr/libexec/dbus-daemon-launch-helper` setuid so `iwctl` can activate iwd
  after boot or a crash.

The default relay is
`ws://172.245.67.49:9002` (the `ws-bridge` host with Tor SOCKS); the direct CDP
default is `http://127.0.0.1:9222`. Browsers block `ws://`/`http://` from an
HTTPS page, so an HTTPS-hosted shell must point these at TLS-terminated
`wss://`/`https://` endpoints (or be opened from `http://localhost`).
`client/lib/relay.js` and `client/lib/cdp.js` report `INSECURE_RELAY` /
`INSECURE_CDP` instead of a vague connection failure when the scheme is mixed.
Verify a bridge with `relayPing()` or `relayHttp()` (for example against an
onion service).

In static mode:

- `client/lib/static-api.js` answers the same `/api/*` paths as the Node
  bridge inside the page (`api-client.js` routes there when the mode meta tag
  is present). Data lives in the IndexedDB database `orbit-browser`.
- `client/lib/browser-db.js` owns the schema (`kv`, `documents`, `events`,
  `fs_nodes`, `fs_revisions`, `services`) with an in-memory fallback when
  `indexedDB` is unavailable, and per-resource mutation locks.
- `client/lib/service-manager.js` is the IndexedDB-backed service manager used
  by the Services app and the static API (`/api/services`). The catalog in
  `service-catalog.js` derives ingestion services from `SOURCES`; each running
  service gets a dedicated module worker (`client/workers/service-worker.js`)
  that executes a pipeline loop, streams logs and returns cycle writes. Desired
  state, config, cursors, run stats and restart policy persist in the `services`
  store, workers resume on boot, and logs are appended to the unified event log
  as `log.appended` events with `source: service:<id>`.
- `client/lib/browser-events.js` is the append-only event log, command log and
  optional cross-tab `BroadcastChannel` fan-out; `bus-client.js` reports it as
  an always-connected bus.
- `client/lib/browser-fs.js` implements `/work` and `/fn` nodes with
  revisions; `browser-functions.js` evaluates stored lambdas in the page and
  records runs/tests as IndexedDB documents. Built-in `web-*` and `wiki-*`
  passes are seeded once and upgrade only when untouched (`seededHash`).
- `client/lib/browser-web.js`, `browser-ingest.js` and `browser-camera.js`
  implement browser logins/cookie metadata, ingestion state plus direct GitHub
  connect/device-flow operations, and camera captures stored as self-contained
  photos. Vault reveals return the same object shape as the Node bridge.
- `client/apps/browser.js` detects `proxy: false` from `/api/web/config` and
  loads sites directly in the sandboxed frame (with its own origin storage)
  instead of using `/api/web/p/*`.
- Storage routes that need a host process stay honest: host system/network
  controls, passkeys, the Google OAuth callback and host-proxied page fetching
  return explicit `503 STATIC` errors or `NO_OAUTH_CLIENT`.
- `public/sw.js` caches the shell and media, supports push/doorbell signals,
  and works under a project subpath.

Direct CDP and relay transports are plain browser modules under `client/lib/`:

- `client/lib/cdp.js` discovers targets via `/json/version` and `/json/list`
  and speaks the WebSocket JSON protocol directly. An HTTPS page has the same
  mixed-content rule for `ws://` CDP endpoints as it does for the relay.
- `client/lib/relay.js` speaks the `ws-bridge` contract (`ping` → `pong`, JSON
  `{host, port}` → `{event:"open"}` then raw tunnel bytes) and provides
  `openRelayTunnel`, `relayHttp` and `relayPing`.
- `client/lib/transport.js` wraps both in a dedicated module worker
  (`client/workers/transport-worker.js`) when `Worker` is available and falls
  back to in-page calls otherwise. The Browser app uses it in direct mode for
  CDP credential autofill when an `orbit-cdp-url` endpoint is configured.

## Optional Node + MongoDB bridge

Requirements:

- Node.js (runs the Node bridge, workers and tests).
- MongoDB running as a replica set `rs0` at `127.0.0.1:27017` (data at
  `/data/mongodb` on this host).

```bash
npm install
npm start              # or: node server/server.mjs
```

The server listens on `127.0.0.1:3000` (API/UI shell) and `127.0.0.1:3001`
(web framing proxy). Override with `HOST`, `PORT`, `ORBIT_WEB_PROXY_PORT`,
`MONGODB_URI` (default `mongodb://127.0.0.1:27017/?replicaSet=rs0`), and
`MONGODB_DB` (default `db`).

There is no Nomad, no container runtime and no second supervisor. `mongod`
and the single Orbit Node process are the only host services. The Node process
keeps the host bridge and legacy Mongo-backed API:

| Bridge | Why it is server-side |
| --- | --- |
| `/api/network/*` | Wi-Fi (`iwctl`) and Bluetooth (`bluetoothctl`) radios |
| `/api/system/brightness` | Backlight via logind D-Bus, then sysfs |
| `/api/system/volume` | Default audio sink via `pactl` or `wpctl` |
| `/api/system` | Battery, backlight and host facts from `/proc` + `/sys` |

On-demand Node ingestion is still started from Accounts
(`POST /api/ingest/.../run`) or directly, for example:

```bash
node ingest/google-runner.js   # incremental Google sync for enabled sources
node ingest/github-runner.js   # GitHub discover/fetch (GITHUB_MODE)
node ingest/journal-forward.mjs
```

In the static shell `runIngestion` queues a `command.requested` event for a
browser worker instead of spawning a host process. Accounts can store a GitHub
token directly or run GitHub's device flow after a one-time OAuth app client
id is saved (`NO_OAUTH_CLIENT` guides the user to setup); Google OAuth still
needs a host callback in this build.

## Tests and checks

```bash
npm test          # custom Node runner; records the run when MongoDB is available
npm run check     # node --check over the server, client, scripts and tests
npm run build:static
```

`test/harness.mjs` implements the small API the suite uses (`test`,
`describe`/`it`, `before`/`after`, `beforeEach`/`afterEach`, skip/todo).
`test/run.mjs` runs one file per child process and receives the results as a
single JSON line on stdout — no temporary result files. The Node-only Mongo
suites fail with `ECONNREFUSED 127.0.0.1:27017` when MongoDB is not running;
the static suites (`test/static-api.test.mjs` and
`test/static-transport.test.mjs`) run without MongoDB, using
`fake-indexeddb` and a local WebSocket test server.

Suites:

- `test/core.test.mjs` — event log, projections/state, commands, logs.
- `test/http-sse.test.mjs` — HTTP routes, SSE replay/live/cursor, removed routes.
- `test/offline.test.mjs` — IndexedDB paint/outbox/flush with `fake-indexeddb`.
- `test/test-runs.test.mjs` — run/case persistence and trend summaries.
- `test/workspace.test.mjs` — expectation evaluation, Drive row normalization,
  stable Drive-id file paths.
- `test/entities.test.mjs`, `test/identity.test.mjs` — People entities/receipts
  and signed contact identity.
- `test/static-api.test.mjs` — browser-local `/api/*` parity: IndexedDB state,
  events, entities/inbox, filesystem, lambdas/runs/tests, vault redaction,
  browser logins/cookies, ingestion state, camera captures, test history and
  built-in lambda seeding.
- `test/static-transport.test.mjs` — direct CDP discovery/evaluate, the
  `ws-bridge` ping/tunnel/relay HTTP contract, transport fallback and HTTPS
  mixed-content errors against local test servers.
- `test/earth-tiles.test.mjs` — Esri World Imagery tile URL order, mosaic
  dimensions/coordinates, tile stitching, partial-failure rejection, aborts
  and timeouts.
- `test/planet-view.test.mjs` — globe brightness/view clamping, yaw wrapping,
  zoom steps and reset helpers shared by the shader and settings.

Repository test history (`test_runs` / `test_cases`) is exposed through
`GET /api/tests/summary`, `GET /api/tests/runs?limit=&ok=` and
`GET /api/tests/runs/:id`. In static mode those routes read test-run documents
from IndexedDB when present and otherwise report an honest empty history. This
is separate from lambda tests: `POST /api/code/test` evaluates a stored lambda
and records verdicts in `code_tests` (IndexedDB documents in static mode).

## Runtime notes

### Event log and API

- Append-only log: `db.events` in Node/Mongo, or the `events` store in the
  browser `orbit-browser` IndexedDB database.
- Occurrence time `at` is separate from insertion time; the Node cursor is
  `_id` (`after` query param or `Last-Event-ID`), the static log uses the same
  cursor semantics over local events.
- Unified API under `/api/events`, `/api/events/:id`, `/api/events/stream`,
  `/api/logs`, `/api/commands`, `/api/commands/:id`, `/api/state`,
  `/api/state/:key`. Removed endpoints (`/api/bus/*`, `/api/config*`,
  `/api/os/state*`) return 404.
- Producer commands are fire-and-forget (`POST /api/commands` returns 202);
  results arrive as correlated events. There are no wait/lease/polling loops.
- Static mode replaces SSE with the in-process browser event bus (plus optional
  `BroadcastChannel` fan-out); `/api/events/stream` reports `503 STATIC`.

### Offline behaviour

The client keeps an IndexedDB mirror of state and an outbox of pending writes
for the Node bridge. Writes paint immediately and queue locally; replay is
triggered by writes, the browser `online` event, or returning to visibility.
There are no retry timers or polling loops. In static mode the browser database
is the source of truth, so no mirroring is needed. `public/sw.js` caches the
shell modules, styles, fonts and icon sprite for offline boots.

The browser app uses the Node framing proxy (`:3001`) when `/api/web/config`
reports `proxy: true`. In static mode it loads sites directly in the sandboxed
iframe (`proxy: false`); cross-site `X-Frame-Options` policies apply and the
shell cannot inject into the frame, so autofill uses a matching direct CDP page
target when `orbit-cdp-url` is configured, or stays manual in the
Vault/credentials sheet. Resource loading through the host proxy
(`POST /api/web/fetch`) and the stored `web-tokenize`, `web-select` and
`web-rewrite` lambdas are the local pipeline passes; the iframe remains the
fallback path.

### Omnibar and assistant replies

The shell has no separate status bar or bottom dock. Time, radio state, signal
and battery live in the omnibar's background-free status strip, and tapping the
strip opens the shade. The omnibar handles app launches, music commands, calls
and recent commands locally; suggestions and history come from the entity,
contact and command APIs. Other prompts post to `/api/assistant/stream`; the
Node bridge lazily starts its own `opencode serve --hostname 127.0.0.1 --port 0`
with a random `OPENCODE_PASSWORD`, or uses `OPENCODE_SERVER_URL` /
`OPENCODE_URL` plus `OPENCODE_PASSWORD` when supplied.
`ORBIT_OPENCODE_TIMEOUT_MS` optionally sets an inactivity timeout for a reply;
it is disabled by default so long-running agent turns wait until they finish or
the user presses Stop/Esc. Deltas are relayed as server-sent events and the
session id is kept in `orbit-assistant-session-v1` so follow-up prompts share
context; clearing the conversation starts a fresh session. Project instructions
in `AGENTS.md` are loaded into OpenCode sessions; `ORBIT_OPENCODE_AGENT` /
`OPENCODE_AGENT` and `ORBIT_OPENCODE_MODEL` / `OPENCODE_MODEL`
(`provider/model`) optionally pin an agent and model.

When OpenCode fails (rate limit, provider error, timeout) the stream sends a
`fallback` event with the error reason and the omnibar shows that reason above
the local answer instead of presenting the fallback as an assistant reply.
`lib/assistant.server.js` only searches stored data for short or explicit
search queries; source-code and free-form questions report that OpenCode is
unavailable rather than dumping keyword-matched docs/wiki rows.

Replies stream inline in the omnibar conversation thread instead of opening a
separate assistant window. The Node bridge relays reasoning, tool calls/status/
output and text as `timeline` SSE frames; `client/lib/omnibar-timeline.js` keeps
them ordered, bounded for persistence and settled when a turn stops or the page
reloads, and the omnibar renders reasoning, tool cards and markdown text
segments incrementally with a live caret. Consecutive tool calls collapse into
one expandable group so chains stay compact, and thought blocks are collapsible;
while thinking streams, the expanded block is capped to a five-line scroll
window that follows the newest line. While the omnibar is open the home stage
fades out so the translucent thread never overlaps the tracker widgets. User
prompts are plain right-aligned text in the same thread. Static builds skip the
stream and use the local `/api/assistant` answer through the same inline path.

The omnibar is also a reusable container for contexts. A row of chat heads at
the bottom of the surface switches which pane is visible: the **Orbit**
assistant thread or one of the recent/default apps (the shell passes its recent
app ids). App panes mount the real app element in place and keep their state
while another context is shown; switching only toggles visibility. The busy
message that used to sit in the thread now lives in the rail's status label, so
Stop/Esc and the active context stay visible together. Typing and submitting
from an app context returns to Orbit before the command/assistant run. The head
order and stale-context fallback live in `client/lib/omnibar-contexts.js`.
App panes share the Orbit thread's tinted gradient and top fade so switching
tabs keeps one continuous surface over the wallpaper.

`window.orbit` (`client/lib/orbit-tools.js`, installed at boot by
`client/main.js`) exposes the shell's window-context tooling to the built-in
Console app and browser DevTools. Namespaces cover settings (`get`/`set`/
`toggle`/`list`, including storage-key aliases, dotted paths and quick-toggle
labels), apps, omnibar contexts and prompts, shell surfaces/quick panels,
radios/notifications, and device brightness/volume. `state.snapshot()` returns
settings, device, shell and omnibar state; `screenshot()` captures the page
through the configured CDP endpoint and reports an explicit error when remote
debugging is unavailable; `chain([...], ...)` runs tool steps and functions
sequentially from one call. The Console app evaluates in this same realm, so
for example `await orbit.chain(['settings.set', 'omnibarOpacity', 35],
['apps.open', 'console'])` works directly.

### Home layout, trackers and IndexedDB explorer

The home screen has no weather widget, dock or status bar; only the clock,
Orbital AI/edit controls and the issue/progress tracker cards live over the
wallpaper. Long-press a floatable control to detach it, drag/resize it, and its
geometry is saved through the `floating-layout` state atom (IndexedDB mirror
plus `/api/state`, so it survives reloads and syncs between tabs/tabs and the
bridge). Drags, resizes and zooms autosave on release; the floating toolbar
also has an explicit **Save** button with a brief Saved confirmation. A legacy
`localStorage` `orbit-floating-layout-v1` layout is imported
once when no stored layout exists, and removed `weather`, dock and old app-grid
entries are dropped.

Issues and progress goals are durable `mongoAtom` state
(`client/stores/trackers.js`). The home widgets list every issue with its
status/priority and every goal with its current/target progress in scrollable
lists, so the tracker can be read without opening an app; the widget header and
each row open the full `Issues` / `Progress` app. Fresh installs start from
seeded lists that mirror the current repository state, and the first user edit
replaces those defaults with the stored list. Both widgets use the same
`client/lib/progress.js` arithmetic, so the percentage on a home widget, the
tracker summary and the progress action all agree.

Settings → Storage renders the local mirror status plus an **IndexedDB
explorer** (`client/apps/idb-explorer.js`). It lists the browser-owned
databases `orbit-browser` (`kv`, `documents`, `events`, `fs_nodes`,
`fs_revisions`, `services`) and `orbit-local` (`state`, `outbox`, `pages`),
their record counts, and lets you select a store and inspect/filter record JSON
read-only. This is the same data the shell reads and writes in static mode.

### Real-Earth globe wallpaper

The home wallpaper (`client/globe-wallpaper.js`) is a ray-sphere WebGL globe
rendered from bundled NASA textures in `public/textures/` (Blue Marble day,
Black Marble city lights, cloud cover, ocean mask) with a sun terminator,
drifting clouds, ocean glint, atmosphere bloom, starfield and orbital arcs.
When the network is reachable it progressively overlays keyless Esri World
Imagery tiles (`client/lib/earth-tiles.js`, z2 then z3 stitched into a
Web Mercator texture) and shows the *Powered by Esri* attribution; if Esri is
blocked, slow or offline the globe stays on the bundled textures (with
backoff and reconnect retry). The settings preview uses the bundled textures
only, and WebGL failure falls back to the CSS globe. `public/sw.js` precaches
the textures for offline boots. `test/earth-tiles.test.mjs` covers tile URL
order, mosaic coordinates, stitching, failure rejection, aborts and timeouts.

The globe is intentionally dimmer than the satellite source so widgets and
assistant replies stay legible over it. Earth brightness (20–100%, default 55%)
is stored in the `earth-brightness` atom and the shader dims the planet a
little further while an omnibar conversation is open. Dragging empty home
space rotates the globe (`earth-view`), wheel/pinch zooms it, and the home
planet controls pause/resume auto-spin (`earth-spin`), zoom in/out and reset
the view; the consumer toggle is also in Settings → Wallpaper & style.
`client/lib/planet-view.js` centralizes the shared clamping and view
normalization used by the shader, shell controls and settings preview.

### Files, workspace and lambda tests

The Files app has two tabs. **Drive** lists `google_items` (or browser-local
`files` documents in static mode) and previews local copies; **Workspace**
edits text/code stored in `fs_nodes` (`/work` files and `/fn` lambdas).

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
  numbered copy is created if the name exists). In static mode it imports
  browser `files` documents instead.
- `POST /api/code/test` saves source (optional), invokes the lambda, checks
  `expect` (`ok`, `status`, `contains`, `json`) and records the verdict in
  `code_tests`.
- `GET/POST /api/fn/:name` reads that lambda from `/fn` and evaluates it in the
  page (or server process in Node mode). `call('/fn/name', request)` loads and
  evaluates another stored lambda the same way. No source is written to disk
  or executed with the filesystem in between.
- `POST /api/web/fetch` loads one or more resources through the Mongo cookie
  jar and SSRF guard (Node bridge only) and returns decoded text or base64
  bytes. The seeded `web-tokenize`, `web-select` and `web-rewrite` lambdas are
  the browser's token/resource/HTML passes; each scans one flat list and only
  does one job.
- `GET /api/code/tests/summary?name=` returns pass rate, average duration,
  streak and the latest checks; `GET /api/code/tests` returns history.
- Camera captures (`POST /api/camera/captures`) become `photos` documents; the
  static shell stores self-contained data URLs so Photos works without a media
  endpoint.

The expectation evaluator is under `client/lib/test-eval.js` (re-exported by
`lib/test-eval.js`); the UI shows the pass rate and the per-check reason, so a
failing lambda is diagnosable from the shell.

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
and the static seeder share the implementation in `client/lib/wiki-terms.js`
(`lib/wiki-terms.js` is a Node re-export shim); there is no second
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
node ingest/wiki-index.js --sample=20000 --limit=5000 --dry-run
node ingest/wiki-index.js --limit=5000      # write a measured slice
```

`node ingest/wiki-index.js` is the continuous worker (one cursor, 60-second
idle re-check when run without `--limit`). It is a bulk job: run it when you
want it. The worker is resumable and idempotent: a batch is written before its
cursor moves, re-running rewrites the same rows, and vocabulary ids are never
renumbered. This stage is a forward index only; an inverted term → article
index is the next layer, and is sized from the measured frequencies rather than
guessed.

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
node ingest/wiki-invariants.js          # write
node ingest/wiki-invariants.js --dry-run
```

A word that follows no known anchor is unconstrained, which is the honest
answer; the layer never guesses.

### Logs and troubleshooting

- Unified logs: `/api/logs` or `log.appended` events in the event log.
- `journal-forward` imports journald entries with source = unit or syslog
  identifier; run `node ingest/journal-forward.mjs` to start it.
- MongoDB logs: `/var/log/mongodb/mongod.log`.
- Orbit Node server logs: the foreground `npm start` output or your kiosk unit's
  `journalctl -u <orbit-unit>`.
- If Mongo reads over 16 KiB fail with `MongoNetworkError: connection closed`,
  run `node scripts/patch-mongodb.mjs` and restart the server.
