# EDGE 2.0 Hosting Migration Guide (Render Free -> Railway Singapore)

## Why Render Free Fails EDGE
Render Free web services spin down after ~15 minutes of inactivity and recycle instances unpredictably:
- Continuous 30-second Upstox option-chain polling (`src/server.js`) stops whenever Render sleeps, causing missing NSE sessions (such as Dec 28, 2026) and stale frontend state.
- Cold restarts triggered mid-day cause `EVIDENCE_LIMIT` window drift unless Neon PostgreSQL is queried efficiently.
- GitHub Actions cron (`*/5` / `*/10`) is best-effort and frequently delayed during UTC 03:00–10:59 windows.

---

## Provider Comparison (Always-On Node.js Collector, Continuous Market Hours)

| Provider | Tier / Region | Monthly Cost (Predictable) | Continuous Process | Latency to Upstox (Mumbai) & Neon PG | Notes & Fit |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Railway** *(Recommended)* | Hobby (\$5/mo includes \$5 usage credit) or Pro (\$20/mo), **Southeast Asia (Singapore)** `asia-southeast1` | ~\$5–\$10/mo typical single Node container (~256–512 MB RAM) | Always-on Docker service (`numReplicas = 1`); never sleeps on Hobby+ | ~35–55ms to Mumbai (Upstox); <5ms if Neon is in `ap-southeast-1` | Clean `railway.toml` + `Dockerfile` support, instant rollback deploys, real-time logs, `/healthz` + `/readyz` probes. |
| **Render Paid** | Starter (\$7/mo) or Standard (\$25/mo), Singapore | \$7/mo (512 MB) or \$25/mo (2 GB) | Always-on | ~35–55ms to Mumbai | Higher cost per GB RAM than Railway; simpler if staying on Render. |
| **Fly.io** | Pay-as-you-go `shared-cpu-1x` (`512 MB`), **Singapore (`sin`)** or **Mumbai (`bom`)** | ~\$3–\$6/mo (needs Machine `auto_stop_machines = 'off'`) | Always-on only if `auto_stop` disabled | `bom` ~5ms to Upstox; `sin` ~45ms | Requires `flyctl` Machine supervision (`min_machines_running = 1`); less intuitive billing/dashboard than Railway for a solo operator. |

**Recommendation:** Keep existing **Neon PostgreSQL** (no migration needed, keep data intact) and **Vercel** (`EDGE-UI`), and deploy `edge-backend` as a single always-on container on **Railway (Singapore region)** using `Dockerfile` + `railway.toml`.

---

## Architectural Readiness Built Into `edge-backend`

1. **Docker & Railway config:** `Dockerfile` (`node:22-alpine`, non-root `node` user, built-in `HEALTHCHECK`) and `railway.toml` (`/healthz` liveness probe, `ON_FAILURE` restart policy, `numReplicas = 1`).
2. **Real Health vs Readiness Endpoints (`src/server.js`):**
   - `GET /healthz`: Fast process liveness probe (`200 OK` while alive, `503` on shutdown). Never touches `lastResult` or triggers heavy queries.
   - `GET /readyz`: Readiness check verifying `evidenceInitialized`, Neon PostgreSQL `SELECT 1` latency (via `pingDatabase`), Upstox token configuration flag, `tokenExpired`, and `liveDataFresh`. Returns `503` if Neon PG is unreachable or service is shutting down.
3. **Neon PostgreSQL Resilience (`src/storage/database.js`, `schema.sql`):**
   - Pool size tunable via `EDGE_PG_POOL_MAX` (default `5`), TCP `keepAlive: true`, `connectionTimeoutMillis: 8000` (absorbs Neon compute wake-up without false crashes).
   - `withDbRetry()` automatically retries transient network resets (`ECONNRESET`, `ETIMEDOUT`, `57P01`, `08006`) during startup evidence restore.
   - Non-destructive composite index `edge_evidence_v1_type_recorded_idx(record_type, recorded_at DESC, record_key DESC)` added to `schema.sql` and ensured idempotently at startup (`ensureRuntimeIndexes`) so balanced `POLL_SNAPSHOT` + recent outcome queries stay fast.
4. **Windowed Opportunity Harvesting (`src/research/opportunitySource.js`, `opportunityService.js`):**
   - Eliminates the >32 MiB Neon egress/limit crash (`REPORT_SOURCE_LIMIT`) using chunked descending `seq` pagination capped cleanly inside memory limits plus failure backoff (`1m -> 15m` exponential).
5. **Clean Shutdown (`src/server.js`):**
   - `SIGTERM`/`SIGINT` stops background polling timers (`pollTimer`), Telegram/Sandbox/KeepAlive/Research loops, closes the HTTP server, and cleanly calls `dataPool.end()` before exiting.
6. **Workflow & Frontend Parameterization:**
   - GitHub Actions (`edge-market-session.yml`, `market-heartbeat.yml`) read `vars.EDGE_BACKEND_URL` (defaulting to current Render URL until switched).
   - `EDGE-UI` centralizes backend origin configuration in `config.js`.

---

## Required Environment Variables (Names Only — Never Commit Values)

Set these on **Railway Service Variables**:
- **Core / Server:**
  - `PORT` (Railway injects `PORT`; default fallback is `10000`)
  - `EDGE_ALLOWED_ORIGINS` (e.g. `https://edge-backend-mbcs.vercel.app,http://localhost:3000,capacitor://localhost,http://localhost`)
  - `EDGE_KEEPALIVE` (`false` on always-on Railway so internal self-pinging isn't needed)
- **PostgreSQL (Neon):**
  - `EDGE_DATA_DATABASE_URL` (primary Neon connection string)
  - `EDGE_PUSH_DATABASE_URL` (fallback/push subscription schema connection string if distinct, or same Neon DB)
  - `EDGE_PG_POOL_MAX` (optional, default `5`)
- **Market Data (Upstox):**
  - `UPSTOX_ACCESS_TOKEN`
  - *(Optional daily token refresh / config vars used by your setup, if any)*
- **Evidence & Memory Tuning:**
  - `EDGE_EVIDENCE_MEMORY_LIMIT` (optional; default `250`, max `2000`)
  - `EDGE_LIGHTWEIGHT_EVIDENCE` (optional; `'true'` keeps changed-state collection lean)
  - `EDGE_OPPORTUNITY_REPORTS_ENABLED` (`true` if opportunity reports/harvesters are active)
  - `EDGE_OPPORTUNITY_MAX_SOURCE_BYTES` (optional; stays inside safe JSON budget)
- **Sandbox / Risk / Notifications (Paper Only):**
  - `EDGE_PUSH_OWNER_TOKEN` (owner auth secret for Command Centre / Control / Ledger / Push admin routes)
  - `EDGE_VAPID_PUBLIC_KEY`
  - `EDGE_VAPID_PRIVATE_KEY`
  - `EDGE_VAPID_SUBJECT`
  - `EDGE_TELEGRAM_BOT_TOKEN`
  - `EDGE_TELEGRAM_CHAT_ID`
  - `EDGE_SANDBOX_ENABLED` (`true` for paper sandbox lifecycle)
  - `EDGE_AUTO_ARM` (`true` or `false` per your preference)
  - `EDGE_SANDBOX_MONTHLY_GUARDIAN_ENABLED` (`true`)
  - `EDGE_AUTOPILOT_ENABLED` (`true` or `false`; strictly **PAPER** only)
  - `EDGE_SHADOW_EVENTS_ENABLED` (`true` if collecting 1m shadow events)

Set in **GitHub Repository Variables** (after Railway verification passes):
- `EDGE_BACKEND_URL` -> your new `https://<railway-service>.up.railway.app` URL.

Set in **EDGE-UI (`config.js` / Vercel)**:
- Update `BACKEND_URL` in `EDGE-UI/config.js` (or `vercel.json` CSP `connect-src`) once Railway passes parallel bake-in verification.

---

## Step-by-Step Zero-Downtime Migration & Rollback Plan

### Phase A: Parallel Bake-In (Do NOT disturb Render traffic yet)
1. Push updated `edge-backend` commits to GitHub.
2. In Railway Dashboard -> **New Project -> Deploy from GitHub Repo** -> select `bhaumiknaiksi-debug/edge-backend`.
3. Under **Service Settings -> Networking / Region**, select **Southeast Asia (Singapore)** (`asia-southeast1`). Generate a public `.up.railway.app` domain.
4. Add all required environment variables listed above (copy directly from Render Environment settings; set `EDGE_KEEPALIVE=false` on Railway). Keep Render running untouched.
5. Verify Railway deployment health BEFORE switching anything:
   - `curl -s https://<railway-url>/healthz` -> HTTP `200`, `"ok": true`.
   - `curl -s https://<railway-url>/readyz` -> HTTP `200`, `"ready": true`, `"postgres.ok": true`.
   - `curl -s https://<railway-url>/evidence/health` -> HTTP `200`.
   - `curl -s https://<railway-url>/api/v1/market/status` -> valid `phase`, `serverTime`, `liveDataFresh`.
6. **Note on Duplicate Poll Protection:** While both Render and Railway point to the same Neon database briefly during bake-in, Postgres `edge_evidence_v1` primary keys (`sha256` hash of `recordType|id`) and `ON CONFLICT DO NOTHING` prevent duplicate `POLL_SNAPSHOT` records. However, **turn OFF `EDGE_SANDBOX_ENABLED` / `EDGE_TELEGRAM_*` on Railway during smoke verification OR turn them OFF on Render immediately before enabling on Railway** so you do not run two concurrent paper autopilot loops or double-send Telegram alerts!

### Phase B: Traffic Cutover
1. Disable Render auto-deploy / scale down Render service (or stop sandbox/Telegram on Render) right as you enable `EDGE_SANDBOX_ENABLED=true` & Telegram/WebPush on Railway.
2. Update `EDGE-UI/config.js` (`BACKEND_URL`) and `EDGE-UI/vercel.json` (`connect-src`) to the Railway URL and deploy frontend on Vercel (keep Render URL in `EDGE_ALLOWED_ORIGINS` only if needed, otherwise Railway URL + Vercel URL).
3. Set GitHub Actions Repository Variable `EDGE_BACKEND_URL` to `https://<railway-url>`.
4. Verify during the next live NSE session (`09:15–15:45 IST`):
   - Live quotes updating every ~30s in Vercel UI
   - `/evidence/health` returning HTTP 200
   - `/api/v1/opportunities/status` healthy without egress spikes

### Rollback Procedure (< 2 Minutes)
1. Revert `EDGE-UI/config.js` + `EDGE-UI/vercel.json` to `https://edge-backend-r1ng.onrender.com` and redeploy Vercel (or restore previous Vercel deployment instantaneously in Vercel Deployments).
2. Unset or restore GitHub Repository Variable `EDGE_BACKEND_URL`.
3. Re-enable Render service (and toggle off Railway service so sandbox/Telegram doesn't duplicate).
4. Zero database rollback is needed — all schema changes (`CREATE INDEX IF NOT EXISTS`) are purely additive and backwards-compatible with Render.
