# Orbit OS Shell — Agent Notes

Read `GOALS.md`, `ARCHITECTURE.md`, and `README.md` before changing behaviour.

## What this is

A touch-first personal OS shell. The primary deployment is a static browser
shell: the page owns its data and logic in IndexedDB (`client/lib/browser-db.js`),
answers the same `/api/*` paths as the Node bridge (`client/lib/static-api.js`),
and works offline. An optional Node + MongoDB bridge (`server/`, `lib/*.server.js`)
adds host radios/system controls, ingestion, and the OpenCode assistant.

## Layout

- `client/` — Lit + nanostores UI shell (`os-shell.js`, `omnibar.js`, apps, stores, lib).
- `public/` — static assets, `elements.css`, `styles.css`, `icons.svg`, service worker.
- `server/` — Node HTTP server and route modules; one process on `127.0.0.1:3000`.
- `lib/` — shared Node/server modules (`opencode.server.js`, `assistant.server.js`, Mongo, data).
- `scripts/` — build/static export (`build-static.mjs`), icon builder, Pi bridge/kiosk.
- `test/` — custom test runner; `test/run.mjs` spawns one child per `*.test.mjs`.

## Commands

- `npm run check` — syntax check across server, client, scripts, tests.
- `npm test` — full suite; needs MongoDB replica set `rs0` on `127.0.0.1:27017`.
  Use `node test/run.mjs test/<file>.test.mjs --no-record` for a single file.
- `npm run build:static` — copy `public/` + `client/` to `dist/` with static meta.
- `npm start` — run the Node bridge (`HOST`, `PORT`, `MONGODB_URI`, `MONGODB_DB`).

## Conventions

- Progress and issues live in the shell's built-in **Issues** and **Progress**
  apps (`client/stores/trackers.js`), not in markdown checklist files. The home
  tracker widgets list the same issue/goal rows directly; when behaviour changes,
  keep those list trackers' seeded/default state aligned with the real repository
  status.
- Plain ESM, no bundler, no new runtime dependencies or frameworks. Keep code
  consistent with the surrounding file (naming, 2-space indentation, small helpers).
- Shared browser/Node logic belongs under `client/lib/`; Node-only modules under `lib/`.
- Static mode must not silently depend on Node-only routes; return explicit errors
  or implement the browser-local path in `client/lib/static-api.js`.
- Keep shell UI background-free over the wallpaper: text shadows and subtle
  borders only where existing styles establish them.
- The home wallpaper (`client/globe-wallpaper.js` + `client/lib/earth-tiles.js`)
  is a real-Earth WebGL globe: bundled NASA textures in `public/textures/` are
  the offline/base layer, and keyless Esri World Imagery tiles overlay it when
  online (keep the *Powered by Esri* attribution visible whenever they do). No
  bundler, no Cesium/three.js dependency. Keep the `textures/` entries in
  `public/sw.js` so offline boots still have the globe.
- Globe brightness, spin and drag/zoom view persist through the
  `earth-brightness`, `earth-spin` and `earth-view` atoms in
  `client/stores/settings.js`; shared clamping lives in
  `client/lib/planet-view.js`. Keep the shader dim while a conversation is open
  and the home planet controls reachable without covering widgets.
- Preserve user changes in the working tree; do not reset or rewrite unrelated files.

## Assistant / Orbit AI

- The omnibar (`client/omnibar.js`) posts prompts to `POST /api/assistant/stream`.
- The Node bridge streams replies from a lazily spawned `opencode serve`
  (`lib/opencode.server.js`), reusing the session id kept in localStorage.
  Reasoning, tool and text updates are relayed as `timeline` SSE frames;
  `client/lib/omnibar-timeline.js` and the omnibar renderer must stay in sync
  with those event shapes.
- This file (`AGENTS.md`) is loaded into OpenCode sessions. Keep it accurate so
  the assistant knows the repo structure and constraints.
- `ORBIT_OPENCODE_AGENT` / `OPENCODE_AGENT` selects an OpenCode agent;
  `ORBIT_OPENCODE_MODEL` / `OPENCODE_MODEL` (form `provider/model`) selects a model.
- When OpenCode is unavailable (rate limit, provider error, timeout), the server
  falls back to local data answers in `lib/assistant.server.js`. Local fallback is
  only for stored-data lookups (inbox, calendar, system, contacts, files, wiki/docs),
  never a substitute for reading source code. The omnibar must show the failure
  reason and label the fallback instead of presenting it as an assistant answer.
- Do not guess about code or local data: read the actual files/collections or say
  what is unavailable.
