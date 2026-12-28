# EDGE 2.0 — Autonomous Engineering Revival Handover

Generated: 2026-12-28 (UTC)
Author: Principal Engineering Agent (`Antigravity`)
Repositories:
- Backend: `https://github.com/bhaumiknaiksi-debug/edge-backend`
- Frontend: `https://github.com/bhaumiknaiksi-debug/EDGE-UI`

---

## 1. Executive Summary & Audit Overview

This revival audited the full EDGE 2.0 stack (backend collectors, decision engines, risk/ledger subsystems, paper execution, Neon PostgreSQL storage, hosting CI, PWA/Capacitor frontend, and open/unmerged PRs) and resolved the live root causes behind evidence degradation, Tier A signal starvation, unrealistic stop collapses, Render free-tier session outages, and mobile UI layout/configuration defects.

**Non-Negotiable Safety & Strike Rules Verified:**
- **Strike selection preserved untouched:** Zero changes to [`src/engine/strikeEngine.js`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/engine/strikeEngine.js) and [`src/engine/candidatePlanEngine.js`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/engine/candidatePlanEngine.js) (`git diff main..revival/complete -- src/engine/strikeEngine.js src/engine/candidatePlanEngine.js` = `0` lines; `SINGLE_STRIKE_ONLY = true` preserved).
- **Fail-closed risk & GUARDIAN controls preserved:** Consolidated single owner-limit truth via PR #81 reconciliation; kept GUARDIAN monthly caps, losing-streak breaker, daily loss locks, and `STOP` priority untouched.
- **Paper/sandbox execution ONLY:** Zero live broker order-placement endpoints introduced; `liveOrdersSupported: false` remains enforced across engine, API, and Command Centre.
- **Data integrity & zero secrets:** Existing Neon evidence/tables retained untouched; zero historical prices/Greeks fabricated; zero secrets committed or logged.

---

## 2. Identified Problems & Root-Cause Resolutions

| # | Area | Root Cause | Resolution |
| :--- | :--- | :--- | :--- |
| 1 | **Neon DB Egress Stampede & `REPORT_SOURCE_LIMIT` Outage** | `edge_evidence_v1` grew to ~44k+ rows; full-history JSON exceeded 32 MiB, throwing `REPORT_SOURCE_LIMIT` and clearing cache while `opportunityService.cycle()` hammered all 4 harvesters x 4x/min (~113 MB/min egress). | [`src/research/opportunitySource.js`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/research/opportunitySource.js) now uses descending chunked `seq` pagination stopping safely at 85% byte budget with FIFO windowed eviction and `scope: 'WINDOWED_LATEST'` honesty metadata; [`src/research/opportunityService.js`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/research/opportunityService.js) short-circuits harvesters on read failure and applies exponential backoff (1m to 15m). |
| 2 | **Evidence Health HTTP 503 & Missing Sessions** | (a) Render free tier slept across the Dec 28 session; (b) cold start wrote an off-hours `CLOSED` `POLL_SNAPSHOT`; (c) `EVIDENCE_LIMIT=100` restored mostly outcome rows, leaving ~12 poll snapshots; (d) NSE 2027 holiday calendar was absent. | Balanced Postgres `load()` `UNION` query + IST market-hours (`09:15–15:45`) `sessionDates(30)` lookup in [`src/evidence/postgresEvidenceStore.js`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/evidence/postgresEvidenceStore.js); filtered off-hours snapshots in [`src/evidence/evidenceHealth.js`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/evidence/evidenceHealth.js); guarded appends to `phase === 'OPEN'` and raised default `EDGE_EVIDENCE_MEMORY_LIMIT` (`100` -> `250`, max `2000`) in [`src/server.js`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/server.js); added full NSE 2026 & NSE 2027 F&O holiday calendars in [`src/health/marketClock.js`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/health/marketClock.js). |
| 3 | **Tier A Trigger Starvation (`WAIT_FOR_TRIGGER`)** | [`src/server.js`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/server.js) set `support = ATM - 3` (`spot - 150`) and `resistance = ATM + 3` (`spot + 150`), which slid forward continuously with spot while [`src/engine/entryEngine.js`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/engine/entryEngine.js) required `spot >= resistance` (or `<= support`) — structurally unmeetable. | Added [`structuralAnchorTrigger()`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/engine/entryEngine.js#L101-L319) using real intraday levels (`ORB_HIGH`/`ORB_LOW` prioritized when within `maxExt`, `SWING_15M`, `SWING_5M`, `PDH`/`PDL`, `CPR_TC`/`BC`, `VWAP` pullback) with ATR extension limits and `LIQUIDITY_SWEEP` / 5m counter-trend false-break filters; preserved legacy fallback when structure is absent. |
| 4 | **Unrealistic `₹0.05` Stop Collapse (`stopLimit = 0`)** | [`src/server.js`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/server.js) & [`src/engine/riskEngine.js`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/engine/riskEngine.js) anchored long option stops solely to distant `peWall`/`ceWall` (often 300–400 pts away), collapsing option stops to `0.05` (`stopLimit = 0`, blocking sizing). | Updated [`directionalRisk()`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/engine/riskEngine.js#L139-L241) and `tradeLegs` stop/target wiring in [`src/server.js`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/server.js) & [`src/research/opportunityCensus.js`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/research/opportunityCensus.js) to pick the nearest structural invalidation beyond `minStopGap` with `.basis` provenance while preserving fail-closed guards. |
| 5 | **Risk Limits Duplication & Sandbox `ACK_HALT` / Idle Bugs** | Unmerged PR #81 (`one-set-of-limits`) had to be reconciled with `EDGE_AUTO_ARM`, `RECORD_ONLY`, `GUARDIAN`; idle throttles incremented `tickCount` ahead of `lastTickAt` (causing 10s stale rejections in Command Centre) and blocked `/ack-halt` on `SANDBOX_READ_UNAVAILABLE`. | Integrated PR #75 (`decisionRecorder`) & PR #81 (`ownerLimits` + `riskMath`); fixed idle skip bookkeeping, stale pre-`ACK_HALT` tick refresh, and allowed `ACK_HALT` for `SANDBOX_READ_UNAVAILABLE` in backend [`control.js`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/execution/control.js) & [`sandboxService.js`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/execution/sandboxService.js) + frontend [`command-centre.js`](file:///home/antigravity/bhaumiknaiksi-debug/EDGE-UI/command-centre.js); wired `DEFAULT_NSE_HOLIDAYS` into `sandboxEngine`. |
| 6 | **Paper Execution Replay Sync** | [`src/replay/paperEvidence.js`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/replay/paperEvidence.js) rejected `OPENING_RANGE_SHADOW_V2`/`V3` rows (`paperEvidence.test.js` failing). | Integrated PR #65 and updated confirmed version allowlist to accept `OPENING_RANGE_SHADOW_V1`, `V2`, and `V3`. |
| 7 | **Render Free-Tier Sleep & Shutdown/DB Fragility** | Render free web tier slept during NSE sessions; `server.js` lacked `/healthz` vs `/readyz` separation, DB transient retry backoff, `pollTimer` shutdown cancellation, and `isTradingDay()` default guard (`NaN` crash when called without arg). | Added [`/healthz` & `/readyz`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/server.js#L1252-L1286), `isTradingDay(time = Date.now())`, `pollTimer` cleanup & `dataPool.end()` drain, [`src/storage/database.js`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/storage/database.js) `withDbRetry`/`pingDatabase`/`ensureRuntimeIndexes`, composite index in [`schema.sql`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/storage/schema.sql), `Dockerfile`, `.dockerignore`, `railway.toml`, parameterized GH workflows, and [`docs/hosting-migration.md`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/docs/hosting-migration.md). |
| 8 | **Frontend Config Hardcoding, CSP, & Mobile Rendering** | `EDGE-UI` hardcoded `https://edge-backend-r1ng.onrender.com` across 7 files, had invalid `frame-ancestors 'none'` inside `<meta CSP>`, rendered literal `\n` strings in HTML, hid `.reconnect-btn` on `<=390px`, overflowed `.alpha-oi` (`white-space:pre`), clipped `READ THE ROOM`, showed `"1 DAYS LEFT"` & `"Tier B ·  ·"`, and risked bottom dock overlap over footer. | Created single-source [`config.js`](file:///home/antigravity/bhaumiknaiksi-debug/EDGE-UI/config.js) + `meta[name="edge-backend-url"]`; moved `frame-ancestors 'none'` & security headers to [`vercel.json`](file:///home/antigravity/bhaumiknaiksi-debug/EDGE-UI/vercel.json); removed literal `\n`; fixed responsive CSS, button shrink/wrap, `.reconnect-btn` visibility, DTE pluralization, empty separator join, dock clearance, `ENTRY_WINDOW_CLOSED` text, `sw.js` `edge-shell-v17`, Capacitor `www/` build, and Chrome CDP layout check ([`scripts/browser-layout-check.mjs`](file:///home/antigravity/bhaumiknaiksi-debug/EDGE-UI/scripts/browser-layout-check.mjs)). |

---

## 3. GitHub Branches, PR Disposition & Local Commit References

**Important Note:** `git push` to GitHub returned HTTP `403` (`Permission denied`) from the VM's scoped token because the repositories were not attached with write scopes in project resources. All work is cleanly committed locally on linear branches ready to push (`revival/complete` in both repos integrates every change cleanly; individual track branches are also preserved in `edge-backend`).

### `edge-backend` (`/home/antigravity/bhaumiknaiksi-debug/edge-backend`)
Base upstream `origin/main`: `0e2c8fc` (`#107`).
- **Integration Branch (contains all 4 tracks):** `revival/complete`
- **Track Branches (linear chain above `main`):**
  1. `fix/egress-evidence-and-calendar` — commit `3988e88`
  2. `feat/limits-and-sandbox-fixes` — commits `8aef410` (merges PR #75 `origin/test/decision-recorder-seam`) -> `d4b0fb9` (integrates PR #81 `origin/feat/one-set-of-limits` + sandbox/holiday fixes)
  3. `feat/entry-timing-and-lifecycle` — commits `56c3c77` (merges PR #65 `origin/research/offline-paper-execution-20261028`) -> `c131d95` (structural intraday entry triggers, structural risk stops, V1/V2/V3 paper replay fix, regression tests)
  4. `ops/hosting-migration-readiness` — commit `aefd48c` (Docker, Railway Singapore config, `/healthz` & `/readyz`, DB retry & covering index, workflow parameterization, `docs/hosting-migration.md`)
  5. `revival/complete` — starts at `ops/hosting-migration-readiness` + this `EDGE_REVIVAL_HANDOVER.md` commit.

**Requested Backend PR Investigation Outcomes:**
- **PR #103 (`origin/evidence-restore-error-visible`):** Partially superseded / mitigated on `main` (`src/server.js` already catches and logs sanitized `{ name, code, message }` without credential leakage); left unmerged to avoid conflicting churn, while `withDbRetry()` handles transient Neon wake errors directly.
- **PR #86 (`origin/feat/control-page-limits`):** Superseded by PR #81 (`origin/feat/one-set-of-limits`), which we integrated and verified.
- **PR #81 (`origin/feat/one-set-of-limits`):** Integrated cleanly into Track 2 (`d4b0fb9`), reconciled with `EDGE_AUTO_ARM`, `RECORD_ONLY`, and `GUARDIAN`.
- **PR #75 (`origin/test/decision-recorder-seam`):** Merged cleanly into Track 2 (`8aef410`) alongside `OPEN`-market session guard.
- **PR #65 (`origin/research/offline-paper-execution-20261028`):** Merged cleanly into Track 3 (`56c3c77`), plus fixed `V2`/`V3` shadow timing acceptance in `paperEvidence.js`.

### `EDGE-UI` (`/home/antigravity/bhaumiknaiksi-debug/EDGE-UI`)
Base upstream `origin/main`: `f75f684` (`#56`).
- **Integration Branch:** `revival/complete` (synced with `revival/ux-config-and-mobile-polish`)
- **Commits:** `c77478b` (core config, CSP, mobile overflow, dock clearance, DTE & separator fixes, Chrome CDP check) + Command Centre wording polish commit.

**Requested Frontend PR Investigation Outcomes:**
- **PR #57 (`origin/command-centre-iphone-polish`):** Cherry-picked and completed all remaining unmerged pieces onto `revival/ux-config-and-mobile-polish` (fixed literal `\n` strings on lines 18 and 999, added `ENTRY_WINDOW_CLOSED` wording & IST-day note, fixed bottom clearance).
- **PR #54 (`origin/chore/agent-skills-setup`):** Confirmed doc/agent metadata PR only (`CLAUDE.md`, `docs/agents/*`); unnecessary for runtime UI execution. Simple contract/calendar branches (`origin/ui/simple-market-session-calendar`, `origin/ui/simple-market-and-contracts`) were already substantially present on `main`; fixed remaining pluralization (`1 DAY LEFT`), middot (`Tier B ·  ·`), and mobile responsive defects.
- **PR #46 (`origin/feat/edge-three-second-copilot`):** Core co-pilot UI already integrated into `main` via Stitch terminal (`#stitch-decision`); resolved residual header/freshness consistency bugs.
- **PR #32 (`origin/fix/pwa-offline-market-state`):** Already superseded on `main` by `updateMarketStatusUI()` + `pwa.js` offline handlers checking `!navigator.onLine`.
- **PR #8 (`origin/edge-vnext41-entry-semantics`):** Superseded on `main` by modern Stitch/Simple/Orchestration state gating (`READY_TO_EXECUTE` vs `WAIT_FOR_*`).

---

## 4. Hosting Migration Details (Render Free -> Railway Singapore)

Full comparative evaluation (Railway Hobby/Pro Singapore `asia-southeast1` vs Render Starter/Standard Singapore vs Fly.io `sin`/`bom`), dual-run cutover checklist, duplicate-order protection, and rollback plan live in [`docs/hosting-migration.md`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/docs/hosting-migration.md).

**Recommended Production Topology:**
- **Backend:** **Railway** (Hobby \$5/mo base or Pro \$20/mo), **Southeast Asia (Singapore)** `asia-southeast1`, built from `Dockerfile` + `railway.toml`, `numReplicas = 1`, `healthcheckPath = "/healthz"`. Keeps process continuously alive during `09:15–15:45 IST` NSE sessions with low latency to Upstox (Mumbai) and Neon PostgreSQL (`ap-southeast-1`).
- **Database:** Keep existing **Neon PostgreSQL** unchanged (zero destructive migrations).
- **Frontend:** Keep **Vercel** (`EDGE-UI`), updating only `meta[name="edge-backend-url"]` / `config.js` + `vercel.json` `connect-src` during cutover.
- **GitHub Actions Heartbeat / Market Session:** Automatically switches when GitHub repo variable `EDGE_BACKEND_URL` is set (`vars.EDGE_BACKEND_URL || 'https://edge-backend-r1ng.onrender.com'`).

---

## 5. Database & Migration Status

- Existing tables (`edge_evidence_v1`, `edge_trade_ledger_v1`, `edge_trade_snapshots_v1`, `edge_trade_snapshot_matches_v1`, telegram/sandbox/push tables) remain **100% intact with zero data loss or table drops**.
- **Additive schema update:** `CREATE INDEX IF NOT EXISTS edge_evidence_v1_type_recorded_idx ON edge_evidence_v1(record_type, recorded_at DESC, record_key DESC);` added to [`src/storage/schema.sql`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/storage/schema.sql) and invoked idempotently at backend startup (`ensureRuntimeIndexes(dataPool)`).
- No manual migration is strictly required if Postgres credentials allow index creation on startup; running `npm run migrate:data` safely applies [`schema.sql`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/src/storage/schema.sql) idempotently.

---

## 6. Deployment URLs

- Current Live Backend (Render): `https://edge-backend-r1ng.onrender.com`
- Current Live Frontend (Vercel): `https://edge-backend-mbcs.vercel.app`
- Target New Backend (after user deploys Railway Singapore): `https://<your-railway-service>.up.railway.app`

---

## 7. Required Environment Variables (Names Only — No Secret Values)

### Backend (`edge-backend` on Railway)
- `PORT` (injected by Railway; defaults to `10000`)
- `EDGE_DATA_DATABASE_URL`
- `EDGE_PUSH_DATABASE_URL`
- `EDGE_PG_POOL_MAX` *(optional, default `5`)*
- `UPSTOX_ACCESS_TOKEN`
- `EDGE_ALLOWED_ORIGINS` *(include `https://edge-backend-mbcs.vercel.app,http://localhost:3000,capacitor://localhost,http://localhost`)*
- `EDGE_KEEPALIVE` *(set `false` on always-on Railway)*
- `EDGE_PUSH_OWNER_TOKEN`
- `EDGE_VAPID_PUBLIC_KEY`
- `EDGE_VAPID_PRIVATE_KEY`
- `EDGE_VAPID_SUBJECT`
- `EDGE_TELEGRAM_BOT_TOKEN`
- `EDGE_TELEGRAM_CHAT_ID`
- `EDGE_EVIDENCE_MEMORY_LIMIT` *(optional; defaults to `250`, max `2000`)*
- `EDGE_LIGHTWEIGHT_EVIDENCE`
- `EDGE_OPPORTUNITY_REPORTS_ENABLED`
- `EDGE_OPPORTUNITY_MAX_SOURCE_BYTES`
- `EDGE_SANDBOX_ENABLED`
- `EDGE_AUTO_ARM`
- `EDGE_SANDBOX_MONTHLY_GUARDIAN_ENABLED`
- `EDGE_AUTOPILOT_ENABLED` *(strictly PAPER only)*
- `EDGE_SHADOW_EVENTS_ENABLED`

### GitHub Repository Variable (`edge-backend`)
- `EDGE_BACKEND_URL` *(set to Railway URL once bake-in passes)*

### Frontend (`EDGE-UI`)
- Single centralized configuration: `<meta name="edge-backend-url" content="...">` in `index.html`, `DEFAULT_BACKEND` in `config.js`, and `connect-src` in `vercel.json`.

---

## 8. Test Results & Verification Evidence

All suites were executed on the final integrated commits prior to creating this document and will be re-confirmed right after committing `EDGE_REVIVAL_HANDOVER.md`:

- **Backend Syntax & Full Regression (`edge-backend`):**
  - `npm run test:syntax`: **PASS** (`node --check` on every `.js` file in `src/`).
  - `npm run test:all`: **PASS** (exit `0` across all ~36 suites including `chainQuotes`, `vnext`, new `entryTriggerTiming` baseline-vs-new + strike invariance suite, `setupObservability`, `setupScanner`, `cprEngine`, `chartIntelligence`, `signalTier`, `candidatePlanEngine`, `gammaConcentration`, `optionExecutionIntelligence`, `marketContext`, `setupEvidence`, `outcomeHarvester`, `researchCandidateHarvester`, `replayEngine`, `evidenceEngine`, `tradingFriction`, `evidenceIntelligence`, `signalFunnel`, `priceActionResearch`, `evidenceArchive`, `evidenceHealth`, `test:collection`, `test:push`, `test:telegram`, `marketFreshness`, `marketClock`, `keepAlive`, `ledger`, `kiteTradebook`, `kitePnl`, `database.test.js`, `postgresEvidenceStore.test.js`, `test:snapshots`, `test:planner`, `test:shadow-timing`, `test:shadow-events`, `test:signal-recording`, `test:decision-recorder`, `test:upstox-sandbox`, and `test:opportunities` [`oneSetOfLimits`, `limitsGuards`, `paperExecution`, `paperEvidence`]).
- **Live Server Probe & Graceful Shutdown Smoke (`edge-backend`):**
  - Spawned `node src/server.js` on isolated port `14321`, verified HTTP `200` JSON responses on `/healthz`, `/readyz`, and `/api/v1/market/status`, sent `SIGTERM`, confirmed exit code `0`.
- **Strike Selection Invariance Check:**
  - `git diff main..revival/complete -- src/engine/strikeEngine.js src/engine/candidatePlanEngine.js` -> `0` changed lines.
- **Frontend Syntax, Unit/Smoke & Mobile Bundle (`EDGE-UI`):**
  - `for f in *.js scripts/*.mjs; do node --check "$f"; done`: **PASS**
  - `npm run test:ui` (`edge-frontend-smoke.mjs` + `push-enrollment-check.mjs` + Chrome CDP `browser-layout-check.mjs`): **PASS** across `1280x712`, `768x1024`, `390x844`, and `320x568` in both **Simple** and **Pro** modes across all 3 tabs (`radar`, `trade`, `lab`), verifying zero horizontal overflow, zero CSP `frame-ancestors` console errors, zero literal `\n`, visible `.reconnect-btn` on mobile, unclipped `READ THE ROOM` button with Diagnostics expanded, zero dock-over-footer collisions, `"1 DAY LEFT"` grammar, and clean separator strings.
  - `npm run mobile:build`: **PASS** (clean `www/` bundle including `config.js` & `mobile.js`).

---

## 9. Outstanding External Blockers

1. **GitHub Push Access (`403 Permission Denied`):** The VM environment does not have push permission to `bhaumiknaiksi-debug/edge-backend` or `bhaumiknaiksi-debug/EDGE-UI`. Changes sit cleanly on local branch `revival/complete` (and track branches) inside `/home/antigravity/bhaumiknaiksi-debug/`.
2. **Hosting / DB Provider Tokens Absent in VM:** No Railway, Vercel, Render, or Neon CLI API tokens exist inside the VM (`EDGE_DATA_DATABASE_URL` and live secrets are not loaded here). Live Railway Singapore provisioning, live Neon index timing/inspection, and Vercel production deployment require the owner to push the local commits and connect Railway/Vercel per the runbook.

---

## 10. Rollback Instructions

### Git / Code Rollback
- **Backend:** Keep `main` unchanged or revert to `0e2c8fc`. Each Track can also be reviewed/pushed independently (`fix/egress-evidence-and-calendar`, `feat/limits-and-sandbox-fixes`, `feat/entry-timing-and-lifecycle`, `ops/hosting-migration-readiness`).
- **Frontend:** Revert `main` to `f75f684` or select previous deployment in Vercel Dashboard (`Deployments -> Instant Rollback`).

### Production Traffic & Hosting Rollback
1. Restore `<meta name="edge-backend-url">`, `config.js` `DEFAULT_BACKEND`, and `vercel.json` `connect-src` to `https://edge-backend-r1ng.onrender.com` and redeploy/roll back Vercel.
2. Restore or clear GitHub Repository Variable `EDGE_BACKEND_URL`.
3. Re-enable the Render backend service (ensure Railway `EDGE_SANDBOX_ENABLED` / Telegram are disabled before re-enabling them on Render so duplicate alerts/ticks do not run).
4. **No Postgres rollback required:** All SQL additions (`CREATE INDEX IF NOT EXISTS edge_evidence_v1_type_recorded_idx`) are strictly additive and safe for older backend revisions.

---

## 11. Exact Next Actions for You (Owner)

1. **Review & Push Local Commits** (from your local machine or after connecting GitHub write access):
   - From `/home/antigravity/bhaumiknaiksi-debug/edge-backend`: merge `revival/complete` into `main` (fast-forward) and `git push origin main` (or push individual track branches).
   - From `/home/antigravity/bhaumiknaiksi-debug/EDGE-UI`: merge `revival/complete` into `main` and `git push origin main` (Vercel will auto-deploy the UI).
2. **Provision Railway Singapore Service (`edge-backend`):**
   - Follow Phase A in [`docs/hosting-migration.md`](file:///home/antigravity/bhaumiknaiksi-debug/edge-backend/docs/hosting-migration.md): deploy `edge-backend` from `main` in **Singapore (`asia-southeast1`)**, copy environment variables from Render (set `EDGE_KEEPALIVE=false`), keep `EDGE_SANDBOX_ENABLED=false` initially during bake-in, and verify `/healthz`, `/readyz`, `/evidence/health`, and `/api/v1/market/status` all return HTTP `200`.
3. **Cut Over Live Traffic (Zero Downtime):**
   - Disable sandbox/Telegram on Render -> enable them on Railway.
   - Update `<meta name="edge-backend-url">`, `config.js` (`DEFAULT_BACKEND`), and `vercel.json` (`connect-src`) in `EDGE-UI` to the Railway `.up.railway.app` URL and push.
   - Set GitHub Actions variable `EDGE_BACKEND_URL` in `edge-backend` repository settings to the Railway URL.
4. **Verify Next Live NSE Session (`09:15–15:45 IST`):**
   - Confirm continuous ~30s NIFTY feed freshness, `/readyz` Neon PG status, `/api/v1/opportunities/status` stability, and structural Tier A trigger telemetry cleanly resolving prior `ATM±3` starvation.
