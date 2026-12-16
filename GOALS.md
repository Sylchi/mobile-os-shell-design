# Mobile OS Shell — Goals

## Intent

Build a personal, local-first OS that works for the user. The device should be useful mostly offline, using local browser storage for durable personal knowledge instead of disposable build/cache churn.

## Core goals

- **Boot into the real GUI shell.** Boot lands in the web/client shell with apps and visible UI. The framebuffer boot terminal is debug/recovery only, not the OS. The browser is one app, not the shell.
- **Browser owns its data and logic.** The durable boundary is `client/lib/browser-db.js` (IndexedDB `orbit-browser`). A browser-local router answers the same `/api/*` paths as the legacy server, and files, lambdas, events, saved logins, vault metadata and ingestion state live in the page. External services are only involved in explicit network actions and ingestion.
- **One-time bulk ingest, then trickle.** Import full history in bulk (messages, mail, contacts, calendar, photos/files, docs, wiki/map, digital history). After that, only small incremental updates as data arrives.
- **AI chat is the main interaction channel.** The assistant answers by pulling relevant local records and can render tables, timelines, graphs, infographics, maps, and context cards grounded in stored data.
- **Unify communication.** No separate silo apps for the same thing. Normalize email/SMS/WhatsApp/Instagram/Telegram/Facebook/etc. into one model: accounts, identities/people, threads, messages.
- **Simple runtime.** Static files served to the browser, plus optional host capabilities as a thin Node + MongoDB bridge. No bundler, Nomad, container runtime or duplicate supervisors. The page runs its own service worker (shell cache, offline boot, push signals), uses a dedicated transport worker for direct CDP and WebSocket relay traffic, and can optionally call the Node host for radios, backlight, volume, battery and legacy Mongo-backed ingest/import.
- **One append-only event log.** Browser mode keeps `events` in IndexedDB; Node mode keeps `db.events` in MongoDB. Both are the source of truth for events, logs, commands, and derived state; producers append and return without waiting, consumers subscribe (in-process bus plus optional `BroadcastChannel` in the browser, SSE/change streams in Node), and current state is projected from events. Tasks/commands/events/state are simple documents; keep the schema minimal.
- **Device-owned identity/reachability (direction).** Accounts/handles belong to the device. Per-contact endpoints can be granted/revoked (e.g., Tor hidden services). Avoid security theater that sends plaintext through third-party intermediaries.
- **Direct network paths where the browser can reach them.** Connect directly to Chrome DevTools Protocol, and use the `ws-bridge` relay as an optional Tor/bootstrap transport. An HTTPS deployment requires `wss://` endpoints because browsers block mixed content.

## Non-goals / convergence rules

- Don't add services/apps by default; converge existing data and flows.
- Don't compute expensive views on request when they can be materialized from ingested data.
- Don't require network for recall of already-cached personal/world data.
- Don't duplicate message silos; use one normalized conversation model and one inbox UI.
- Keep ingestion/storage policy explicit: personal data is durable; build caches are disposable.
