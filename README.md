# OpenEnvelope

**Envelope budgeting for the agentic era**

Production-ready personal finance system with authenticated API, onboarding flow, end-to-end browser tests, and S3-compatible encrypted backups.

OpenEnvelope is an open-source, self-hostable budgeting application designed for couples using YNAB-style envelope budgeting. It works with most major consumer banks worldwide through a flexible adapter system, maintaining complete data sovereignty and privacy.

## Features

- 🏦 **Bank-Agnostic**: Works with CSV, OFX/QFX, email alerts, and PDF statements
- 🔒 **Privacy-First**: Self-hosted, all data stays on your infrastructure
- 💑 **Built for Couples**: Separate and shared envelopes for household budgeting
- 📧 **Real-Time Alerts**: Email alert integration for instant pending transactions
- 🔄 **Smart Matching**: Automatic matching of email alerts to posted transactions
- 📊 **Transaction Reconciliation**: Statement periods with balance checkpoints
- 🎯 **Envelope System**: YNAB-style envelope budgeting with monthly allocations
- 🔐 **Secure**: Content-addressed document storage with audit trails
- 🐳 **Easy Deploy**: Single `docker compose up` deployment
- 💾 **Simple Backups**: Lightweight encrypted backups to S3/R2

## Install (one command)

```bash
curl -fsSL https://raw.githubusercontent.com/seahyc/open-envelope/main/install.sh | bash
```

Needs git, Docker (Compose v2) and openssl. It clones the repo, writes a `.env` with fresh random secrets, builds the image and starts it at <http://localhost:3100>. It binds to localhost with no login, so put it behind an auth proxy (Cloudflare Access, Tailscale) before exposing it. Re-run it any time to update.

## Quick Start (manual)

### Prerequisites

- Docker and Docker Compose
- Node.js 20+ (for development)

### Deploy with Docker

1. Clone the repository:

```bash
git clone https://github.com/seahyc/open-envelope.git
cd open-envelope
```

2. Create `.env` file:

```bash
cp .env.example .env
```

3. Generate Age encryption key for backups:

```bash
age-keygen -o age-key.txt
cat age-key.txt  # Copy the public key to BACKUP_AGE_PUBLIC_KEY in .env
```

4. Prepare host directories. The image runs as uid 1000 (`node`). A bind-mounted
   `./backups` directory must be owned by uid 1000, or switch to a named volume:

```bash
mkdir -p data backups
sudo chown 1000:1000 backups
# or in docker-compose.yml use: backups:/backups
```

5. Start the application:

```bash
docker compose up -d
```

6. Access the application at `http://localhost:3100`

### Features

- **Authentication**: Google sign-in and email magic link (sessions); Cloudflare Access JWT remains an optional extra gate for self-hosters
- **Onboarding**: Multi-household first run for any couple (`docs/ux/onboarding-general.md`) — invite partner, bank-agnostic data in, guided envelopes
- **Tenancy**: `household_id` on every tenant table; existing single-household files migrate to tenant `#1` (`hh-1`) with no data rewrite
- **Multi-Source Import**: CSV, OFX, email alerts (RFC822), and PDF statement parsing
- **Bulk Historical Import**: CLI and API for importing entire folder trees of statements
- **LLM-Powered Intelligence**: Optional Codex integration for merchant categorization and unknown format parsing
- **Envelope Budgeting**: Shared and personal envelopes with "ready to assign" workflow
- **Automated Reconciliation**: Statement periods, balance checks, transfer detection
- **Encrypted Backups**: Age-encrypted, zstd-compressed, S3-compatible storage
- **End-to-End Tested**: Playwright browser tests covering full user flows

## Development

```bash
npm install
npm run dev
```

Environment variables (see `.env.example`):
- `APP_MODE=hosted|selfhost`
- `AUTH_MODE=session` (Google + magic link), `header` (Access-only), or `none` (tests)
- `ACCESS_GATE=1` to require a valid Access JWT *and* a session
- `AUTH_HEADER_NAME=X-Auth-User`
- `ALLOWED_EMAILS=alex@example.com,sam@example.com` (Access allowlist / tenant `#1` self-host)
- `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` for Cloudflare Access
- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` for Google sign-in
- `AUTH_SIGNUP=1` required (with `AUTH_MODE=session`) to enable Google / magic-link sign-up; default off
- `AUTH_MAGIC_CAPTURE=1` (dev/test only: magic-link URL in JSON, no SMTP)
- `INGEST_API_KEY` for webhook ingestion
- `CONTEXT_LOCATION` + `LOCATION_DEVICES`, `CONTEXT_SMS` + `SMS_FEEDS` for the phone feeds (see "Phone Feeds")
- `CONTEXT_PHONE` + `PHONE_AGENTS` + `APNS_*` for questions to the phone app (see "Phone app")
- `AGENT_READ_TOKENS` (and optionally `AGENT_HOME`) for read-only assistant access (see "Read-only access for assistants")
- `DEMO_MODE=true` to load synthetic data on startup
- `LLM_PROVIDER=none|codex|openai` for optional AI features (hosted: app-level key + per-household cap; self-host: bring your own)
- Product spec: `docs/ux/onboarding-general.md`

The server runs on port 3100, and Vite dev server runs on port 5174 with proxy to the API.

## Architecture

OpenEnvelope is built on a six-layer data model that maintains complete traceability from raw bank documents to budget allocations:

```mermaid
graph TB
    A[Raw Documents] -->|Adapters| B[Observations]
    B -->|Matching| C[Transactions]
    C -->|Period Checkpoints| D[Statement Periods]
    C -->|Rules + Review| E[Categorization]
    E -->|Allocate| F[Budget/Envelopes]
    
    subgraph "Layer 1: Storage"
        A
    end
    
    subgraph "Layer 2: Parsing"
        B
    end
    
    subgraph "Layer 3: Accounts"
        G[Accounts]
    end
    
    subgraph "Layer 4: Transactions"
        C
        H[pending → posted → reconciled]
    end
    
    subgraph "Layer 5: Statements"
        D
    end
    
    subgraph "Layer 6: Budget"
        E
        F
    end
    
    B -.-> G
    C --> G
    D --> G
```

### Data Model

1. **Raw Documents**: Immutable, content-hashed (SHA-256) files stored in object storage (S3/R2 or local disk)
2. **Observations**: Normalized transaction data extracted by adapters (CSV, OFX, email, PDF)
3. **Accounts**: Bank accounts with aliases, groups (budget/credit/tracking), and lifecycle dates
4. **Transactions**: State machine (pending → posted → reconciled) with observation traceability
5. **Statement Periods**: Balance checkpoints for reconciliation with discrepancy detection
6. **Budget**: YNAB-style envelopes with Ready to Assign, monthly allocations, and shared/personal ownership

### Key Features

#### Idempotent Imports

Re-importing the same document is a no-op. Documents are content-hashed, and observations are deterministically ID'd from their content.

#### Alert → Statement Matching

1. Email alerts create **pending** transactions immediately
2. Statement imports match pending transactions by amount, date window, and merchant similarity
3. Matched transactions transition to **posted** with both observations linked
4. Holds that never post after 14 days are flagged to review queue
5. FX amounts can change during matching (common for international transactions)

#### Reconciliation

Statement periods capture opening and closing balances. The reconciliation process:
- Sums all posted transactions in the period
- Compares calculated vs. stated closing balance
- Flags discrepancies for review

Every transaction traces back to its source observation(s) and raw document.

## Adapters

OpenEnvelope uses a plugin system for importing transactions from different sources.

### Built-in Adapters

#### CSV Adapter

Generic CSV import with configurable column mapping:

```typescript
{
  accountHint: "1234",      // Last 4 digits or account nickname
  dateColumn: "Date",
  amountColumn: "Amount",
  merchantColumn: "Description",
  referenceColumn: "Reference",  // Optional
  hasHeader: true,
  delimiter: ","
}
```

#### OFX/QFX Adapter

Supports Open Financial Exchange format (most US banks):
- Parses STMTTRN blocks
- Maps TRNTYPE to transaction kinds
- Extracts FITID as reference
- Handles DTPOSTED timestamps

#### Email Alert Adapter

Pattern-based email parsing for transaction alerts:

```typescript
{
  name: "sample-bank",
  fromPattern: "alerts@bank.com",
  subjectPattern: "Card Alert",
  accountHintRegex: "Card ending in (\\d{4})",
  amountRegex: "\\$([\\d,.]+)",
  merchantRegex: "at ([A-Za-z0-9 ]+)",
  dateRegex: "(\\d{2}/\\d{2}/\\d{4})",  // Optional
  kind: "purchase"  // Optional default
}
```

#### PDF Statement Adapter

Regex-based PDF statement parser (requires custom configuration per bank format):

```typescript
{
  accountHintRegex: "Account: (\\d+)",
  transactionRegex: "(\\d{2}/\\d{2})\\s+(.+?)\\s+([-\\d,.]+)",
  dateGroup: 1,
  merchantGroup: 2,
  amountGroup: 3
}
```

### Creating Custom Adapters

Implement the `Adapter` interface:

```typescript
interface Adapter {
  readonly name: string;
  readonly supportedMimeTypes: string[];
  parse(content: Buffer, documentHash: string): Promise<ParsedObservation[]>;
}
```

Example:

```typescript
export class MyBankAdapter implements Adapter {
  readonly name = 'mybank';
  readonly supportedMimeTypes = ['text/csv'];

  async parse(content: Buffer, documentHash: string): Promise<ParsedObservation[]> {
    // Parse your bank's format
    return observations;
  }
}
```

Register your adapter in `src/server/index.ts`:

```typescript
const adapters = [
  new MyBankAdapter(),
  // ... other adapters
];
```

## Deployment

### Docker Compose (Recommended)

The included `docker-compose.yml` provides a complete setup:

```yaml
services:
  openenvelope:
    build: .
    ports:
      - "3100:3100"
    volumes:
      - ./data:/data
      - ./backups:/backups
    environment:
      - AUTH_MODE=header
      - AUTH_HEADER_NAME=X-Auth-User
```

### Releasing to a server with a pinned image

`ssh SERVER 'bash -s' -- FULL_SHA < scripts/release-on-server.sh` builds that commit on the server, copies the database to `/data/release-<time>-<sha7>.db`, switches the image and waits until the app is healthy. It then deletes the copies made for earlier releases, so one copy remains, for undoing the live release. If the app does not start or become healthy, it deletes nothing and prints how to undo.

It expects a checkout in `~/openenvelope` (or `OE_DIR`) with this in `docker-compose.override.yml`; the service and the container have the same name, and there is one `image: openenvelope:` line, indented with spaces:

```yaml
services:
  openenvelope:
    container_name: openenvelope
    image: openenvelope:abcdef0
```

### Automatic upgrades

On a server with a pinned image (above), `sudo scripts/auto-update/install.sh` adds a systemd timer that checks `main` every five minutes and releases its newest commit with `release-on-server.sh`, once every CI run for that commit has passed. A release that does not become healthy is rolled back to the previous image; the database is never restored or deleted. A release that touches the database code keeps an extra copy, `/data/pre-migration-*.db`.

It holds, and says why, a release that changes `scripts/offsite-backup.py` (update the backup gate first) or `docker-compose.yml` (update the server's copy by hand), and one that would undo a rollback made by hand. `openenvelope-autoupdate status | check | approve SHA | pause | resume` controls it. Set `NOTIFY_CMD` in `/etc/openenvelope-autoupdate.env` to be told about held and failed releases; without it they show only in `journalctl -u openenvelope-autoupdate`.

The installed scripts are copies: a change to them takes effect after running the installer again. Undo with `sudo scripts/auto-update/install.sh --uninstall`. Anyone who can merge to `main` can change what runs on the server.

### Free Hosting Option: Oracle Cloud + Cloudflare

Deploy on Oracle Cloud Always Free tier (ARM-based VM):

1. **Provision Oracle Cloud VM**:
   - 1-4 ARM-based cores
   - 6-24 GB RAM
   - Ubuntu 22.04 LTS

2. **Install Docker**:

```bash
curl -fsSL https://get.docker.com -o get-docker.sh
sudo sh get-docker.sh
```

3. **Clone and deploy**:

```bash
git clone https://github.com/seahyc/open-envelope.git
cd open-envelope
cp .env.example .env
# Edit .env with your settings
docker compose up -d
```

4. **Configure Cloudflare Access** for authentication:
   - Add your domain to Cloudflare
   - Go to Zero Trust → Access → Applications
   - Create a new self-hosted application
   - Set "Subdomain" to `budget` (or your choice)
   - Add access policies (email domain, specific users, etc.)
   - In "Advanced Settings", set "Header Name" to `X-Auth-User`

5. **Set up Cloudflare R2** for backups:
   - Create R2 bucket in Cloudflare dashboard
   - Generate R2 API token
   - Update `.env` with S3-compatible R2 credentials
   - Configure lifecycle rule for 30-day retention

### Authentication

OpenEnvelope supports trusted header authentication, designed to work behind reverse-proxy SSO like Cloudflare Access, Authelia, or Authentik.

Set in `.env`:

```bash
AUTH_MODE=header
AUTH_HEADER_NAME=X-Auth-User
```

The header value becomes the user identifier. All operations are scoped to this user.

### Email Alert Ingestion (Optional)

Two ways in. Both feed the same ingest path, and both dedupe by `Message-ID`, so you can run them side by side.

#### A. Mailbox poller (simplest, no forwarding rules)

The app reads alert emails straight from your mailbox over IMAP every few minutes. Nothing runs on your laptop, and you need no Cloudflare Worker or mail-forwarding rules.

For Gmail, turn on 2-Step Verification and create an app password at <https://myaccount.google.com/apppasswords>. Then set:

```
MAIL_POLL_IMAP_USER=you@gmail.com
MAIL_POLL_IMAP_PASSWORD=<16-character app password>
# Optional: send alerts to one member's ingest mailbox (Connections → Email shows the address)
MAIL_POLL_RECIPIENT=<member ingest address>
```

On Gmail the poller searches **All Mail**, so alerts that you archive or auto-forward are still found. It uses a Gmail search for bank transaction alerts (OCBC, DBS/POSB/PayLah, UOB). Set `MAIL_POLL_QUERY` to any Gmail search to change it.

| Variable | Default | Purpose |
| --- | --- | --- |
| `MAIL_POLL_IMAP_USER` | unset (poller off) | Mailbox login |
| `MAIL_POLL_IMAP_PASSWORD` / `MAIL_POLL_IMAP_PASSWORD_FILE` | | App password, or a file that holds it |
| `MAIL_POLL_IMAP_HOST` / `MAIL_POLL_IMAP_PORT` / `MAIL_POLL_IMAP_TLS` | `imap.gmail.com` for Gmail addresses / `993` / `true` | Other IMAP providers |
| `MAIL_POLL_MAILBOX` | `auto` (Gmail All Mail, otherwise `INBOX`) | Folder to search |
| `MAIL_POLL_QUERY` | bank alert search | Gmail search (`X-GM-RAW`); Gmail only |
| `MAIL_POLL_FROM` | bank alert domains | Comma-separated sender domains or addresses, for non-Gmail servers |
| `MAIL_POLL_RECIPIENT` | unset (default household) | Member ingest address used for routing |
| `MAIL_POLL_INTERVAL_SECONDS` | `300` (min 60) | Poll interval. Failures back off up to 1 hour |
| `MAIL_POLL_LOOKBACK_DAYS` | `3` | Window searched each poll. After an outage the window stretches back to the last good poll. Raise it once to backfill |
| `MAIL_POLL_MAX_PER_RUN` | `25` | Messages ingested per poll |

`GET /api/connections/mail-poll` shows the last poll, the last success, the last error and the ingested count (`stale: true` after three missed intervals). A message that fails three times is skipped.

#### B. Cloudflare Email Routing → Worker (real time)

Use `workers/email-ingest`. It signs each message with `EMAIL_INGEST_HMAC_SECRET`. Its README covers deployment, the single catch-all routing rule, and the app env (`EMAIL_INGEST_DOMAIN`, `EMAIL_INGEST_HMAC_SECRET`, `PUBLIC_ORIGIN`). Then forward bank alerts to the member's ingest address, for example with a Gmail filter.

The older `cloudflare-worker/` script authenticates with `X-API-Key`. When `EMAIL_INGEST_HMAC_SECRET` is set, the app rejects that header with a 401, so do not deploy it next to an HMAC setup.

### Phone Feeds (Optional)

Two feeds a phone can send straight to your server. Both are off by default and both sit on the public ingest path with their own per-device secret. Details, limits and phone setup are in `docs/ux/context-signals.md` (§4 and §19).

| Feed | Endpoint | Turn on with | Phone side |
| --- | --- | --- | --- |
| Location | `POST /api/ingest/location` | `CONTEXT_LOCATION=1`, `LOCATION_DEVICES=deviceId:member:secret` | OwnTracks app in HTTP mode; import a `.otrc` file or tap an `owntracks:///config?inline=...` link |
| SMS bank alerts | `POST /api/ingest/sms` | `CONTEXT_SMS=1`, `SMS_FEEDS=feedId:member:secret` | iOS Shortcuts automation: "Message contains ..." → Get Contents of URL |

SMS that looks like a one-time code is dropped and never stored. An SMS from a known bank that reads as a complete card or account alert goes through the same pipeline as an email alert; everything else is kept as raw text for 90 days.

#### Phone app

A native iOS app can replace OwnTracks: it posts the same OwnTracks messages to `/api/ingest/location` with the same device credentials, plus `vis` (`arr`/`dep` on points taken from iOS visit events) and `motion` (`still`, `walking`, `running`, `cycling`, `driving`). An arrival followed by a departure at the same spot counts as one place visit, however long the gap.

With `CONTEXT_PHONE=1` it also takes questions from assistants and sends back the answers. Everything sits under `/api/ingest/phone/`, the path that skips the Cloudflare Access login, and each side brings its own credentials.

| Who | Auth | Route | What |
| --- | --- | --- | --- |
| Phone | Basic, the location device's id and secret | `POST /api/ingest/phone/register` | APNs token, `production` or `sandbox`, bundle id, and a P-256 public key (X9.63, base64) |
| Phone | same | `GET /api/ingest/phone/prompts` | Open questions |
| Phone | same | `POST /api/ingest/phone/prompts/:id/answer` | `{"kind":"option","option":"yes"}`, `{"kind":"text","text":"..."}`, `{"kind":"never_here"}` or `{"kind":"dismissed"}` |
| Phone | same | `POST /api/ingest/phone/coach/sets` | A set done: `{"key","exercise","weightKg","reps"}`, with `rir` when known (how many more reps were left), and `at` (ms) when it was done earlier, up to 14 days; `DELETE .../coach/sets/:key` takes it back |
| Phone | same | `POST /api/ingest/phone/coach/session` | Change a planned day: `{"date"}` with one of `"swap":{"exercise","with"}`, `"ease":true` or `"moveTo":"YYYY-MM-DD"`. Safe to repeat. Agents have the same at `/api/agent/fitness/session` |
| Phone | same | `POST /api/ingest/phone/coach/accept` | `{"id"}` of the proposed training week. Today's session is in `GET .../today` under `coach` |
| Phone | same | `GET /api/ingest/phone/screens?platform=&version=` | Screens, cards, order, labels and enabled features for this person, the minimum app version and whether this one must update |
| Assistant | `Bearer agent.<name>.<secret>` from `PHONE_AGENTS` | `POST /api/ingest/phone/agent/prompts` | Ask: `body` (400 chars), optional `title`, up to 3 `options` (`{id,label}`), `allowText`, `place` (`{lat,lng,label}`), `priority` (`normal`/`time-sensitive`), `expiresInMinutes` (5-1440, default 240), `dedupeKey`, `requireUnlock` |
| Assistant | same | `GET /api/ingest/phone/agent/prompts/:id` | The question and its answer |
| Assistant | same | `GET /api/ingest/phone/agent/prompts?since=<ms>` | Its questions changed since then, for polling |
| Assistant | same | `DELETE /api/ingest/phone/agent/prompts/:id` | Withdraw a question still open |
| Assistant | same | `GET /api/ingest/phone/agent/context` | Last location point (battery, motion, visit edge), last place visit, push status, questions left today |

Each person adds phones for themselves, signed in to the web app: `POST /api/connections/devices` (`{"label":"..."}`, the secret is returned once), `GET /api/connections/devices`, and `POST /api/connections/devices/:id/revoke` (their own; the household owner may revoke anyone's). Sharing switches and pause (`/api/ingest/phone/sharing`) change only with that person's phone credential, and a second household member shares nothing until they turn it on.

Guard rails, all on the server:

- **Budget.** At most `PHONE_PROMPT_DAILY_BUDGET` questions (default 4) reach the phone per local day; past it, asking answers `429 {"error":"budget"}`. Every question asked counts, pushed or not, since the app lists open questions either way.
- **Never ask here.** That answer saves a 150 m quiet zone around the question's place (the one the assistant named, else the phone's position when it was asked), or around the phone's position now if neither was known. A later question answers `409 {"error":"quiet_place"}` if either the place it names or the phone's current position is in a quiet zone.
- **Dedupe.** The same `dedupeKey` from the same assistant returns the first question and sends nothing.
- **Encrypted push.** Apple only carries ciphertext: each push is sealed to the phone's public key (ECDH P-256, HKDF-SHA256, AES-256-GCM with the question id bound in). The phone decrypts it in its notification extension. The server keeps only public keys.
- **Scope.** An assistant reads only its own questions. Questions expire (default 4 hours); a late answer is still recorded.

Example, from an assistant:

```bash
curl -sS https://open-envelope.example.com/api/ingest/phone/agent/prompts \
  -H "Authorization: Bearer agent.nova.$NOVA_PHONE_SECRET" -H 'Content-Type: application/json' \
  -d '{"body":"You are at Changi T3. On SQ322 at 23:55?","options":[{"id":"yes","label":"Yes"},{"id":"other","label":"Other flight"},{"id":"dropoff","label":"Dropping someone off"}],"allowText":true,"place":{"lat":1.3554,"lng":103.9864,"label":"Changi T3"},"dedupeKey":"flight-SQ322-2026-12-11"}'
```

### Read-only access for assistants

Bots (or any script) can read through `/api/agent/*` with their own token, without the web login. Every route reads, except the fitness writes, which need the `fitness-write` scope (or `weigh-in`, for the home scale only).

Mint a token, give the first line to the bot (a 0600 file it alone reads), and append the second to `AGENT_READ_TOKENS` in `.env` (comma-separated). The server keeps only a sha256 of each token.

```bash
node scripts/mint-agent-token.mjs nova alex location+finance+events nova
# token=oer.nova.<secret>
# env=nova:alex:location+finance+events:<sha256>:nova
```

To remove a reader without a restart, keep entries in a file instead: `AGENT_READ_TOKENS_FILE=/run/readers/readers`, one entry a line, `#` for comments. The server reads it again when it changes, so a removed line is refused at its next request. Mount the folder read-only and replace the file by renaming a new one over it; a single mounted file keeps pointing at the old one. If the file is missing, none of its readers gets in. A name also in `AGENT_READ_TOKENS` is skipped.

The optional last field lists the phone agents (names in `PHONE_AGENTS`) whose answered questions the token may read in `/api/agent/events`, joined with `+`. Read-token names and phone agent names are separate, so nothing is inferred from the token's name: without the field the feed carries no `phone.answer` events. To grant it on an existing token, append `:<agent>` to its entry in `AGENT_READ_TOKENS`; the hash does not change.

| Scope | Route | What |
| --- | --- | --- |
| any | `GET /api/agent/whoami` | The token's name, member, scopes and the phone agents whose answers it reads |
| `presence` or `location` | `GET /api/agent/presence` | `home`, `away`, `travelling` (over 50 km from home) or `unknown`, and the age of the last point; the motion only with `location`. No coordinates |
| `budget` | `GET /api/agent/budget` | Only `month`, `started`, `lines`, `totals` and `safe`: no payee, income, account or proposal, and it cannot propose |
| `training` | `GET /api/agent/fitness/sets`, `/workouts`, `/body` | The same rows by day, without gym, clock time, notes or source, which would show where the person was |
| `location` | `GET /api/agent/location?hours=24` | The last point (coordinates, battery, motion, network) and place visits in the window |
| `finance` | `GET /api/agent/transactions?days=7&limit=50` | Transactions with account and envelope names |
| `finance` | `GET /api/agent/envelopes` | Envelopes and monthly targets |
| `finance` | `GET /api/agent/budget` | The budget the person sees. `safe.cents` is an upper limit, or null when nothing has been seen this month; quote `partial.note` with it |
| `finance` | `POST /api/agent/budget/proposals` | `{"reason", "changes": [{"id", "monthlyCents"}]}` for lines already in the budget. Changes nothing until the person accepts it in the app; a newer one replaces that assistant's last |
| `shared-finance` | `GET /api/agent/transactions`, `GET /api/agent/envelopes` | Only the household's shared money: what `AGENT_SHARED_FINANCE` names (below). Nothing when it is empty |
| `events` | `GET /api/agent/events?after=<cursor>&limit=100` | Change feed, oldest first: `location.arrived`, `location.left`, `location.point` (first point in each 15 minutes and every motion change), `phone.answer` (only for the token's listed phone agents), and logged training (`fitness.set`, `fitness.workout`). Resume with `next`; `more: true` means read again now |
| `fitness` | `GET /api/agent/fitness/summary?days=60` | Profile, gym calibrations, planned sessions, days trained, the latest set per exercise, latest body metrics |
| `fitness` | `GET /api/agent/fitness/sets?days=90&exercise=squat` | Sets, newest first. For an exercise with `load: "assistance"`, `weightKg` is the machine's help: less is harder, 0 is none, below 0 is weight added to the body |
| `fitness` | `GET /api/agent/fitness/workouts?days=90` / `GET /api/agent/fitness/body?metric=bodyweight_kg` | Workouts (gym or Health) and body metrics |
| `fitness-write` | `POST /api/agent/fitness/sets` | `{"sets": [{exercise, weightKg, reps, performedOn or performedAt, gym?, rir?, durationS?, kind?, notes?, sourceRef?}]}`. A hold has `reps: 0` and `durationS`; `kind` is `working`, `warmup` or `mobility` (optional stretching, which never makes a training day) |
| `fitness-write` | `PUT /api/agent/fitness/exercises/muscles` | `{"exercises": [{name, primary: [], secondary: []}]}`: our own answer to which muscles an exercise trains. It wins over the import's, and an import never changes it. The coach reply counts hard sets with it (`muscles`: this week and the average of the four before; a helper gets half) |
| `fitness-write` | `PUT /api/agent/fitness/exercises/load` | `{exercise, load}` with `added` (the default) or `assistance`: what the weight of an exercise in the library means. An import never changes it |
| `fitness-write` | `POST /api/agent/fitness/workouts` | `{"workouts": [{activity, startedAt, endedAt?, gym?, energyKcal?, distanceM?, avgHr?, sourceRef?}]}` |
| `fitness-write` | `POST /api/agent/fitness/body` | `{"metrics": [{metric, value, unit, measuredAt, sourceRef?}]}` |
| `weigh-in` | `POST /api/agent/fitness/weigh-in` | `{kg, at, mine?}` from the home scale, for Home Assistant. A scale does not say who stood on it, so a weight more than 3 kg from the last one (or with none in 60 days) is not kept and answers `{saved: false, reason: "whose"}`. Ask the person, then send it again with `mine: true`. The scope reads nothing |
| `fitness-write` | `PUT /api/agent/fitness/profile` | `{"fields": {goal, training_age, injuries, …}}`; `null` removes a key |
| `fitness-write` | `PUT /api/agent/fitness/gyms` / `PUT /api/agent/fitness/plan` | A gym's calibration for an exercise (`factor`, `incrementKg`); planned session dates (replaces `from`..`to`) |

Writes are idempotent: `source` (the token's name, or the body's `source`) and `sourceRef` are unique per member, so a retried write or a re-run migration inserts nothing twice. A list is all or nothing: one bad item and nothing is written (400 with the reason).

`AGENT_SHARED_FINANCE` says which money is shared, for a token that answers someone the owner shares a household with: comma-separated rules, set by the owner, never per transaction. `account:<name or alias>` (a joint account or card), `category:<prefix>` (the category or any under it, e.g. `expenses.personal-expenses.housing`), `envelope-owner:<owner>` (transactions in envelopes with that owner, e.g. `shared`, and only those envelopes), `counterparty:<word>` (transfers whose merchant text names that person). Unset, a `shared-finance` token sees no transaction and no envelope.

Home is `AGENT_HOME=lat,lng` when set, otherwise the place with the most time spent in the last 60 days. After twenty failed sign-ins in a minute, further wrong tokens get 429; a right token always works.

Each read is logged with the reader's name, the route, the status and the number of rows, never the query or the content.

Keep `/api/agent/` off the Cloudflare Access bypass. Assistants on the same server call the container directly; publish it on loopback only, for example `ports: ["127.0.0.1:3101:3100"]` in `docker-compose.override.yml`.

## Backup and Restore

### Automated Backups

The included `scripts/backup.sh` script creates encrypted, compressed backups:

1. SQLite `.backup` (consistent snapshot, no downtime)
2. Archive of the local documents directory (`OBJECT_STORAGE_LOCAL_PATH`)
3. Zstd compression
4. Age encryption — `BACKUP_AGE_PUBLIC_KEY` is required (the script exits if unset)
5. Local retention for `BACKUP_RETENTION_DAYS` days (default 7)
6. Optional upload to S3-compatible R2 via the AWS CLI (credentials from env vars only)

The container user is uid 1000 (`node`). If you bind-mount `./backups` from the host,
that directory must be owned by uid 1000. A named Docker volume for `/backups` avoids
the host chown.

Configure in `.env`:

```bash
BACKUP_ENABLED=true
BACKUP_S3_ENDPOINT=https://your-account.r2.cloudflarestorage.com
BACKUP_S3_BUCKET=openenvelope-backups
BACKUP_S3_ACCESS_KEY_ID=your-access-key
BACKUP_S3_SECRET_ACCESS_KEY=your-secret-key
BACKUP_AGE_PUBLIC_KEY=age1...your-public-key
BACKUP_RETENTION_DAYS=7
BACKUP_MAX_BYTES=536870912
```

**Set up cron** (runs daily at 2 AM):

```bash
0 2 * * * /path/to/openenvelope/scripts/backup.sh >> /var/log/openenvelope-backup.log 2>&1
```

### Restore from Backup

```bash
./scripts/restore.sh backups/openenvelope-backup-20240115-120000.tar.zst.age age-key.txt
```

Stop the OpenEnvelope app before restoring (`docker compose stop openenvelope`).
The script detects an open database in two ways: it scans this container's
`/proc` for processes holding the DB/WAL/SHM files, then opens the live DB with
`sqlite3` and runs `PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; ... COMMIT;`
with a short busy timeout. An idle WAL reader in another container on the same
volume does not conflict with a plain `BEGIN EXCLUSIVE; ROLLBACK;`, but this
exclusive locking-mode probe does.

This will:
1. Decrypt with your Age private key
2. Integrity-check the archive with `zstd -t`
3. Reject archive members with absolute paths, `..`, symlinks, or hard links
4. Require an `openenvelope.db` snapshot inside the archive
5. Run `PRAGMA integrity_check` on the snapshot and abort unless it returns `ok`
6. Stage the database and documents fully, then swap both in one step (WAL/SHM
   sidecars are moved aside with the live DB so they cannot replay onto the snapshot)
7. If anything fails, live files are left untouched or reverted
8. Move any existing database/documents aside as `*.pre-restore.*`

### Bucket Lifecycle Policy

Configure S3/R2 bucket to auto-delete old backups:

**Cloudflare R2**: Go to bucket settings → Lifecycle Rules → Add rule:
- Delete objects after 30 days

**AWS S3**: Use lifecycle configuration:

```json
{
  "Rules": [{
    "Id": "DeleteOldBackups",
    "Status": "Enabled",
    "Expiration": { "Days": 30 }
  }]
}
```

## Security

### No Personal Data in Repository

All fixtures and seeds use synthetic data:
- People: "Alex" and "Sam"
- Addresses: 123 Main St, Anytown, USA
- Cards: 4111-1111-1111-1111 (test card number)
- Merchants: Generic names (Coffee Shop, Grocery Store)
- Amounts: Invented values

### Gitleaks Integration

Automated secret scanning via GitHub Actions:

- Runs on every push and PR
- Configured via `.gitleaks.toml`
- Allows synthetic test data in fixtures/tests
- Blocks commits with real credentials

**Pre-commit hook** (optional):

```bash
pip install pre-commit
pre-commit install
```

This runs gitleaks before each commit.

### Data Encryption

- Backups encrypted with Age (modern alternative to PGP)
- Raw documents content-hashed (SHA-256)
- All database access via prepared statements (SQL injection protection)

## API Reference

### Accounts

- `GET /api/accounts` - List all accounts
- `POST /api/accounts` - Create account

### Import

- `POST /api/import` - Upload document (multipart/form-data)
- `POST /api/process-observations/:accountId` - Process observations into transactions

### Transactions

- `GET /api/transactions` - List transactions (filter by account, state)
- `POST /api/transactions/:id/categorize` - Set category and envelope
- `GET /api/review-queue` - Get flagged transactions

### Budget

- `GET /api/budget` - This month: planned, spent and left per line, the most that is safe to spend, what is missing, and open proposals (`?again=1` adds a fresh one from history)
- `POST /api/budget/start` - Accept the proposal from history (`{"amounts": {"<line name>": cents}}`)
- `PUT /api/budget/lines/:id` - Change a line's monthly amount (`{"monthlyCents"}`)
- `POST /api/budget/move` - Cover an overspend from another line, this month only (`{"fromId", "toId", "cents"}`)
- `POST /api/budget/proposals/:id/accept` or `/dismiss` - Decide on an assistant's proposal
- `GET /api/envelopes` - List envelopes
- `POST /api/envelopes` - Create envelope

## Development

### Stack

- **Backend**: Node.js, Hono, SQLite (better-sqlite3)
- **Frontend**: React, Vite
- **Type Safety**: TypeScript (strict mode)
- **Testing**: Vitest
- **Validation**: Zod

### Project Structure

```
openenvelope/
├── src/
│   ├── server/
│   │   ├── adapters/       # Import adapters
│   │   ├── db/             # Database schema & init
│   │   ├── services/       # Business logic
│   │   ├── storage/        # Document storage
│   │   └── index.ts        # Hono API server
│   ├── client/
│   │   ├── views/          # React views
│   │   ├── App.tsx         # Main component
│   │   └── main.tsx        # Entry point
│   └── shared/
│       └── types.ts        # Shared types
├── fixtures/               # Synthetic test data
├── scripts/                # Backup/restore scripts
├── cloudflare-worker/      # Email ingestion worker
└── tests/                  # Test files
```

### Running Tests

```bash
npm test
```

Tests use in-memory SQLite databases and synthetic fixtures.

### Code Standards

- Integer cents everywhere (never floats for money)
- All amounts stored as `amount_cents: number`
- Timestamps as Unix epoch milliseconds
- Content-addressable storage (SHA-256 hashes)
- Idempotent operations (re-running is safe)

## Roadmap

- [ ] Transfer detection and automatic linking
- [ ] Scheduled transactions (recurring bills)
- [ ] Multi-currency support with exchange rates
- [ ] Mobile app (React Native)
- [ ] Bank API integrations (Plaid, Teller)
- [ ] Budget reports and analytics
- [ ] Goals and savings targets
- [ ] CSV export for tax prep
- [ ] Reconciliation workflows
- [ ] Multi-user with permissions

## Contributing

Contributions are welcome! Please:

1. Use synthetic data in all tests and fixtures
2. Run `npm test` before submitting
3. Follow the existing code style
4. Update documentation for new features

## License

MIT License - see [LICENSE](LICENSE) file for details.

## Acknowledgments

Inspired by YNAB's envelope budgeting methodology. Built for the agentic era with AI-first design principles: comprehensive documentation, strong typing, idempotent operations, and extensive test coverage.

## Support

- Issues: [GitHub Issues](https://github.com/seahyc/open-envelope/issues)
- Discussions: [GitHub Discussions](https://github.com/seahyc/open-envelope/discussions)

---

Made with ❤️ for couples who budget together

### Encrypted off-server backup

`scripts/offsite-backup.py` runs on an always-on machine that is not the app server.
It asks the server container for a consistent `VACUUM INTO` snapshot and a manifest of
table row counts, archives the database and documents, encrypts them inside the container
with `age` to a public key whose private key is not on the server, and streams only the
ciphertext to the backup machine. Nothing is decrypted on the server.

Configuration is read from `~/.config/openenvelope/backup.env` (mode 600):

```bash
OE_SSH=backup-host            # ssh name of the app server
OE_CONTAINER=openenvelope
OE_DB=/data/openenvelope.db
OE_DOCS=/data/documents
OE_BACKUP_DIR=~/.local/state/openenvelope-backups
OE_RECIPIENT_FILE=~/.config/openenvelope/backup.recipients   # public keys, one per line; any one of them opens a backup
OE_IDENTITY_FILE=             # empty: the private key is kept off this machine (recommended)
OE_KEEP_DAILY=14
OE_KEEP_WEEKLY=8
OE_NOTIFY_SSH=mac-host        # optional: ssh name where `kaypoh post` can alert; empty disables
```

Commands:

- `backup`: pull one encrypted archive into `daily/`, copy the first good archive of each
  ISO week into `weekly/`, keep 14 daily and 8 weekly copies, and write `status.json`.
- `restore-test [--live] [--require-live-match]`: decrypt the newest daily archive into a
  scratch directory, check `PRAGMA integrity_check`, compare table row counts, schema
  version and document file count with the manifest, then delete the scratch copy.
  Without `OE_IDENTITY_FILE` it checks the newest archive's checksum, then restores one extra
  backup that a one-time key can also open. That covers everything except the kept key itself, so
  run `restore-test --identity-stdin` with the real key on standard input every few months; the
  watchdog asks for it after `OE_MAX_KEY_TEST_AGE_DAYS` (100).
- `watchdog`: fail and alert when the newest daily backup is older than
  `OE_MAX_BACKUP_AGE_HOURS`, the newest weekly copy is older than `OE_MAX_WEEKLY_AGE_DAYS`,
  the last backup failed after the last success, or no restore test succeeded in
  `OE_MAX_RESTORE_TEST_AGE_DAYS`. Alerts are repeated at most once a day through `kaypoh`
  on `OE_NOTIFY_SSH`, and are also written to `backup.log`.
- `status`: print archive names, timestamps, counts and alert state only.

Install the user units from `scripts/systemd/` and link the script as
`~/.local/bin/openenvelope-backup`; enable `openenvelope-backup.timer`,
`openenvelope-backup-restore-test.timer` and `openenvelope-backup-watchdog.timer`.

### Privacy by default

Household financial data belongs to the member with `role = 'owner'`. Another member who signs in gets no accounts, balances, transactions, income, envelopes, budget, review queue, pipeline, orders or CFO view on any route until the owner turns sharing on. The owner's assistant tokens keep working; a partner's assistant needs the owner to share finance (or uses the existing `shared-finance` rules). Phone, email and other ingest routes authenticate their own callers and are unchanged.

Owner-only sharing switch: `GET /api/household/sharing` and `PUT /api/household/sharing` with `{ "memberId": "...", "kind": "finance", "level": "on" | "off" }`.

Read routes refused to an unshared member: `GET /api/cfo`, `/api/cfo/balance-suggestions`, `/api/accounts`, `/api/transactions`, `/api/envelopes`, `/api/budget`, `/api/review`, `/api/review-queue`, `/api/pipeline/graph`, `/api/pipeline/status`, `/api/orders/status`, `/api/transfers`, `/api/reconcile/:accountId/periods`, `/api/connections/sms`.

Write routes that stay owner-only even after sharing: `POST /api/cfo/places`, `/api/cfo/places/:id/balance`, `/api/cfo/places/:id/close`, `/api/accounts`, `/api/envelopes`, `/api/budget/start`, `/api/budget/lines/:id`, `/api/budget/move`, `/api/budget/proposals/:id/accept`, `/api/budget/proposals/:id/dismiss`, `/api/transactions/:id/categorize`, `/api/transactions/:id/resolve`, `/api/review/bulk`, `/api/review/undo`, `/api/review/:id/resolve`, `/api/review/:id/enrich`, `/api/review/:id/payee-note`, `/api/import`, `/api/pipeline/seed-synthetic`, `/api/process-observations/:accountId`, `/api/reconcile/:accountId/periods`, `/api/reconcile/periods/:periodId`, `/api/transfers/detect`, `/api/context/links/:id/confirm`, `/api/context/links/:id/reject`.

Always owner-only: `GET /api/household/export`, `GET/PUT /api/household/sharing`, `POST /api/household/delete`, `GET /api/connections/mail-poll`.

### Balance entry

The home screen's "enter balances" flow opens one list of the places that need a balance. Each row asks for the number and the date; "next" saves that row immediately and moves on, and "I don't use this" closes the place while keeping its history. When a stored statement (latest closing balance for an account with the same name or alias) or a stored email (a balance line mentioning the place) has a number, the row is prefilled and marked "found, please confirm"; nothing is saved until the owner presses next.
