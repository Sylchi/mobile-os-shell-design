# Mobile OS Shell — Goals

## Intent

Build a personal, local-first OS that works for the user. The device should be useful mostly offline, using local storage for durable personal knowledge instead of disposable build/cache churn.

## Core goals

- **Boot into the real GUI shell.** Boot lands in the web/client shell with apps and visible UI. The framebuffer boot terminal is debug/recovery only, not the OS. The browser is one app, not the shell.
- **Mongo is the boundary (reader/writer).** Ingest/workers write normalized data; the UI reads/filters/visualizes/shares/manages it. Read paths do not depend on live external services.
- **One-time bulk ingest, then trickle.** Import full history in bulk (messages, mail, contacts, calendar, photos/files, docs, wiki/map, digital history). After that, only small incremental updates as data arrives.
- **AI chat is the main interaction channel.** The assistant answers by pulling relevant local records and can render tables, timelines, graphs, infographics, maps, and context cards grounded in stored data.
- **Unify communication.** No separate silo apps for the same thing. Normalize email/SMS/WhatsApp/Instagram/Telegram/Facebook/etc. into one model: accounts, identities/people, threads, messages.
- **Simple runtime.** One JS runtime (`msr`/qnode-style) and a small process graph. systemd/kiosk starts `mongod` and the single Orbit server; the server keeps only the light host bridge (Wi-Fi/Bluetooth radios, backlight, volume, battery). No Nomad, Docker/Podman, or duplicate supervisors. Ingestion moves toward browser workers with config/code in IndexedDB.
- **One append-only event log.** `db.events` is the source of truth for events, logs, commands, and derived state; producers append and return without waiting, consumers subscribe over SSE/change streams, and current state is projected from events. Tasks/commands/events/state are simple Mongo documents; keep the schema minimal.
- **Device-owned identity/reachability (direction).** Accounts/handles belong to the device. Per-contact endpoints can be granted/revoked (e.g., Tor hidden services). Avoid security theater that sends plaintext through third-party intermediaries.

## Non-goals / convergence rules

- Don't add services/apps by default; converge existing data and flows.
- Don't compute expensive views on request when they can be materialized from ingested data.
- Don't require network for recall of already-cached personal/world data.
- Don't duplicate message silos; use one normalized conversation model and one inbox UI.
- Keep ingestion/storage policy explicit: personal data is durable; build caches are disposable.
