# GitHub Scraper

Comprehensive GitHub scraper that can enumerate **all public repositories** (~330M+), index file trees, and fetch file contents with content-addressable storage.

## Features

- **Full enumeration** via `/repositories?since=` endpoint (gets literally all repos)
- **Popular-first queue** — the globally most-starred repos are seeded via the search API and fetched before anything else
- **Metadata enrichment** — stars, size, language and the real default branch for every repo (batched GraphQL, separate rate-limit budget)
- **Content-addressable blob storage** (same file across repos stored once via SHA dedup)
- **Pure-Node Git** — smart-HTTP fetch, pack/delta parsing and local object reads need no `git` executable
- **Fully resumable** — restart anytime, picks up where it left off; completed repos are skipped by `_id`
- **Rate limit handling** with automatic backoff
- **Smart filtering** (skip binaries, large files >1MB)
- **Two processes** — discovery/enumeration never blocks content fetching

## Setup

```bash
# from the repository root
npm install
```

The shell connects from **Accounts → GitHub**. Two paths are supported:

- **Create GitHub credential** is the normal path. It uses the github.com
  session already held by the Browser app to create (or find) an OAuth app
  named **Orbit Shell** under your own account, with **Enable Device Flow** on
  and **Expire user access tokens** off. It then runs the device flow and stores
  the resulting non-expiring OAuth token in `db.secrets.github_token`; the
  public client id is stored beside it as `github_oauth_client`. No client
  secret is involved. The app is created on first use, so there is no client-id
  setup step. Sign in to github.com in **Browser** first.
- **Use a token** accepts a personal access token directly as a fallback. The
  panel opens the token page with the needed scopes selected. Personal access
  tokens expire unless you deliberately create a non-expiring one; the OAuth
  path does not.

The indexer reads the stored token from MongoDB. For a standalone host run,
`GITHUB_TOKEN`/`GH_TOKEN` still works:

```
GITHUB_TOKEN=ghp_your_token_here   # optional fallback for standalone tooling
```

## Usage

### 1. Discover repositories

Enumerate all public repositories from GitHub:

```bash
# Start from the beginning
../bin/msr index.js discover

# Resume from last saved position
../bin/msr index.js discover

# Start from specific repo ID
../bin/msr index.js discover --since=1000000

# Limit to N repos (for testing)
../bin/msr index.js discover --limit=10000
```

### 2. Seed the most popular repositories

The enumeration cursor walks GitHub in ID order, so it would take years to reach
today's famous repos. Seeding walks the global star ranking top-down instead:

```bash
# Seed repos with >= 1000 stars (default), resumable — re-run until complete
../bin/msr index.js seed

# Only the top tier
../bin/msr index.js seed --min-stars=50000 --limit=5000
```

### 3. Enrich metadata for discovered repos

`/repositories` returns a trimmed payload (no stars, size, language or default
branch). This fills those in with batched GraphQL, which has its own 5,000
points/hour budget and therefore does not compete with content fetching:

```bash
../bin/msr index.js backfill --limit=5000
```

### 4. Search for specific repositories

Use GitHub search API to find repos matching criteria:

```bash
../bin/msr index.js search "language:rust stars:>1000" --limit=500
../bin/msr index.js search "topic:machine-learning" --limit=1000
```

### 5. Index file trees

Fetch file tree structure (paths, SHAs, modes) for discovered repos:

```bash
../bin/msr index.js index --limit=1000
```

### 6. Fetch file contents

Download actual file contents with smart filtering. Without `--limit` the fetch
runner always takes the most-starred pending repos first:

```bash
../bin/msr index.js fetch --limit=500
```

Skips:
- Binary files (images, executables, archives)
- Files larger than 1MB
- Already-fetched blobs (content-addressable dedup)

### 7. Run all phases

Execute discover → index → fetch in sequence:

```bash
../bin/msr index.js run --limit=100
```

### 8. View statistics

```bash
../bin/msr index.js stats
```

Output:
```
Database Statistics:

Repositories: 1,234,567
  - Tree indexed: 45,678
  - Content fetched: 12,345
Tree entries: 8,901,234
Blobs: 2,345,678
Blob size: 1234.56 MB

Sync state:
  last_repo_id: 999876543
```

## Database Schema

### repos
All discovered repositories with metadata.

### tree_entries
File tree structure (paths, modes, types, SHAs) for indexed repos.

### blobs
Content-addressable storage for file contents. Same file (by SHA) stored once regardless of how many repos contain it.

### state
Tracks enumeration progress for resumability.

## Rate Limits

GitHub API rate limits:
- **Authenticated (REST)**: 5,000 requests/hour — shared by enumeration and tree
  indexing, so discovery is throttled (`GITHUB_CORE_MIN_INTERVAL_MS`) to leave
  budget for fetching.
- **GraphQL**: 5,000 points/hour — a separate budget, used for metadata backfill.
- **Search API**: 30 requests/minute, 1,000 results max per query. Star ranges
  with more than 1,000 matches are split recursively.

The scraper automatically handles rate limiting with exponential backoff.

## Realistic Expectations

To scrape **all** of GitHub:

- **Enumeration** (metadata only): ~27 days continuous at full REST rate
  - 330M repos ÷ 500K repos/hour = 660 hours
  - In practice discovery is throttled so fetching keeps running
- **Tree indexing / content fetching**: the bottleneck
  - A few hundred repos/hour for large, popular repos; much faster for small ones
  - Every popular repo (the seeded star ladder) is prioritised before the
    long tail, so the interesting code lands first

## Architecture

```
index.js             CLI orchestrator
github-runner.js     Continuous worker; GITHUB_MODE=discover|fetch|both
├── db.js              Mongo layer: collections, priority queue, metadata
├── github.js          GitHub API wrapper (REST + GraphQL + search)
├── indexer.js         Tree + content indexing through the Node Git client
├── git/               Smart-HTTP, pack/delta parser, repository reader
└── github-metadata.js Popular-repo seeder + metadata backfill
```

Mongo is the single source of truth: every collection (`repos`, `tree_entries`,
`blobs`, `state`, `google_items`, `wiki_articles`, …) lives in one database on
one server. There is no separate serving layer.

### Processes

Nomad (official Arch package, `raw_exec` driver) owns the application workers;
systemd owns the host services (`mongod`, `nomad.service`). Job specs live in
`../deploy/jobs/` and do not use containers. The GitHub pair are separate jobs:

| Job | Mode | Responsibility |
| --- | --- | --- |
| `github-discover` | `discover` | Seed top-starred repos, backfill metadata, advance the ID cursor |
| `github-fetch` | `fetch` | Download trees + contents, most-starred first, small batches |

Splitting them means a 20-minute fetch of a huge repository never blocks
discovery, and a Nomad restart loses at most the repos currently in flight.
Fetched packs live only in the process; completed objects are persisted in
Mongo.

From the repository root:

```bash
nomad job run -detach deploy/jobs/github-discover.nomad.hcl
nomad job run -detach deploy/jobs/github-fetch.nomad.hcl
nomad job status github-discover
nomad alloc logs <alloc-id> github-discover
```

The other workers (`orbit-server`, `journal-forward`, `world-wiki`,
`world-gmail`, `google-sync`) use the same pattern. `world-wiki` and
`world-gmail` are opt-in CPU-heavy enrichment passes; the root `README.md`
covers Nomad setup, which jobs are always on, and service ownership.

## Google Drive content

`google-sync` also keeps a local copy of Drive content so the shell works
offline. Metadata lands in `google_items` (service `drive`); bytes land under
`ORBIT_DRIVE_CACHE` (default `/data/orbit-media/drive`) at a file named after
the stable Google Drive `externalId`. The row stores `contentHash`,
`contentPath`, `contentMime`, `contentBytes` and `contentStoredAt`.

`contentHash` is an integrity and skip-unchanged field, not the file name.
Editing a Drive file replaces its one local copy; identical bytes in two Drive
files stay two files, so no reference counting or blob GC is needed.

- Google-native files are exported: Docs → `text/plain`, Sheets → `text/csv`,
  Slides → `application/pdf`, Drawings → `image/png`.
- Everything else is downloaded with `alt=media`.
- Folders, shortcuts and files above `DRIVE_MAX_BYTES` (default 25 MB) keep
  metadata only.
- `DRIVE_CONTENT_LIMIT` (default 500) caps downloads per cycle. Rows without
  `contentHash` are retried next cycle, so a large Drive fills in gradually.

`GET /api/media/drive/:id` serves the stored copy with byte ranges and
`?download=1`; `POST /api/fs/import` copies a text file into `/work` for
editing. The Files app shows “index only” until the blob exists.

## Files

- Mongo data lives at `/data/mongodb` (single source of truth)
- `.env` - GitHub token for host-side runs (or connect GitHub in the shell's
  Accounts app; the token is stored in `db.secrets`)

## Tips

- Check progress: `../bin/msr index.js stats`
- Run one worker manually: `GITHUB_MODE=fetch ../bin/msr github-runner.js`
- Seed more deeply: `SEED_MIN_STARS=500 ../bin/msr index.js seed`
- Reset sync state: `../bin/msr index.js reset` (keeps data, resets position)
- Inspect failures: `../bin/msr index.js failures`

## License

ISC
