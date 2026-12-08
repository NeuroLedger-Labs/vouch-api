# vouch-api

Backend for **Vouch**: milestone escrow with portable reputation on Stellar/Soroban.
Part of the stack: [`vouch-api`](.) · `vouch-web` · `vouch-contracts`.

Clients lock payment for a job, release it milestone by milestone, and either side can open a dispute. The API keeps
the **exact same state machine as the contract** (`src/machine.js` ↔ `vouch-contracts`), persists every escrow and event
in SQLite, and tells the UI which actions are allowed right now — so the frontend never re-implements business rules.

## What makes it solid

| | |
|---|---|
| **Persistent** | SQLite (`node:sqlite`): escrows, an append-only event log, idempotency records. Survives restarts and redeploys. |
| **Real login** | Sign-in with a Stellar wallet signature (ed25519, SEP-53 message hashing): single-use 5-minute challenges, 24h HMAC-signed tokens. No passwords, no stored credentials. |
| **Safe concurrency** | Every escrow has a `version`. `ETag`/`If-None-Match` for reads, `If-Match` for writes (412 when stale), and an atomic compare-and-swap in the database so two simultaneous actions can't both win. |
| **Idempotent writes** | Send `Idempotency-Key`; a retried request replays the stored result instead of failing or double-acting. |
| **Money-safe** | Amounts are integer strings handled with BigInt (never floats). A randomized test runs 300 escrows × 25 random actions and asserts that payouts never exceed deposits and that every finished escrow pays out *exactly* what was deposited. |
| **Predictable UI** | `GET /v1/escrows/:id/actions?as=<address>` returns the actions that would succeed for that user, computed by trial-running the real rules. |
| **Hardened** | Actor enforcement per action, body size cap, strict validation (checksummed `G…`/`C…` addresses), rate limits on login/writes, constant-time secret comparison, security headers, zero runtime dependencies. |
| **Reputation** | `GET /v1/reputation/:address`: average rating received, escrows completed, disputes, volume — derived from finished escrows. |

## Run

```bash
export VOUCH_SECRET=$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")
VOUCH_DEV_AUTH=1 VOUCH_WEB_DIR=../vouch-web npm start      # http://127.0.0.1:8788  (dev auth: local only!)
```
Production: leave `VOUCH_DEV_AUTH` unset, set `VOUCH_ARBITER_KEY`, and put it behind HTTPS. See [.env.example](.env.example).

## Lifecycle

`active` → (`submit` → `approve` | `claim` after review window) → `completed` · `dispute` → `disputed` → (`resolve` by arbiter | `resolve_timeout` after 30 days) → `resolved` · `cancel` (only before any work) → `cancelled` · `rate` once finished.

## API (`/v1`)

`GET /meta` · `GET /stats` · `GET /auth/challenge?address=` · `POST /auth/token {address, nonce, signature}` · `GET|POST /escrows` · `GET /escrows/:id` · `GET /escrows/:id/actions?as=` · `GET /escrows/:id/events` · `POST /escrows/:id/{submit|approve|claim|dispute|resolve|resolve-timeout|cancel|rate}` · `GET /reputation/:address`

```bash
# create (dev auth shown; in production send Authorization: Bearer <token>)
curl -X POST localhost:8788/v1/escrows -H 'x-dev-address: G…CLIENT' -H 'content-type: application/json' \
  -d '{"freelancer":"G…","token":"C…","milestones":[{"title":"Design","amount":"1500000000"},"4000000000"],"review_secs":604800}'
```

## Honest limits

- This is the **coordination layer**: it mirrors escrow state and previews exact effects, but it does **not** submit Soroban transactions or watch the chain yet. Money moves on-chain only through `vouch-contracts`. Reconciling API state with on-chain events is the main next step (good first issues below).
- Wallet login uses SEP-53-style message signing; verify against your wallet (e.g. Freighter `signMessage`) before relying on it.
- Single process, in-memory rate limits and challenges. Run one instance, or move them to shared storage first.
- Not audited. Don't hold real funds with it yet.

## Develop

`npm test` — 17 tests: strkey, every state-machine rule and actor check, the conservation invariant, wallet login (valid / wrong key / replayed / expired), and the full lifecycle over HTTP including ETag, If-Match, idempotency, concurrent writers and rate limiting.

Apache-2.0
