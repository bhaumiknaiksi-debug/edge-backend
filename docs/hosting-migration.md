# EDGE 2.0 Hosting Strategy & Migration Guide (Zero-Cost First)

**Mandatory Infrastructure Rule:** Achieve reliable NSE F&O market coverage (`09:15–15:40 IST`) at **`$0/month`** recurring cost before ever considering paid compute. Full free-tier breakdown, quota math, Cloudflare Worker scripts, and Oracle Always Free setup live in [`docs/zero-cost-architecture.md`](./zero-cost-architecture.md).

---

## Verified Zero-Cost Path Comparison (Dec 2026)

| Rank | Setup | Monthly Cost | Market Uptime Reliability | Notes & Action Required |
| :--- | :--- | :--- | :--- | :--- |
| **1A (Zero Card)** | **Render Free (`EDGE_KEEPALIVE=market`) + Cloudflare Worker Cron (`/healthz` every 4m, `08:45–15:55 IST`) + Neon Free (auto-suspend fixes)** | **`$0/mo`** | High during NSE hours (~160h/750h used; external CF Worker eliminates GitHub cron drift) | Uses existing Render, Neon, Vercel, Telegram & GitHub public repos cleanly. Deploy Worker from `scripts/cloudflare-keepalive-worker.js` and set `EDGE_KEEPALIVE=market`. |
| **1B (True 24×7)** | **Oracle Cloud (OCI) Always Free (`ap-mumbai-1` / `ap-hyderabad-1`) + Neon Free / R2 Free / Cloudflare Tunnel** | **`$0/mo`** | Highest (~5ms to Upstox, 0 cold sleep, `200 GB` disk, `10 TB` egress) | Requires card verification only at signup (stay strictly on Free Tier + set `$0.01` budget alert). Provision `VM.Standard.E2.1.Micro` (`1 GB` + `1 GB` swap via `deploy/oci-always-free-setup.sh`) or Ampere A1 if available. |
| **Last Resort (Only If Approved)** | **Railway Hobby / Render Starter** (Singapore) | `\$5–\$7/mo` | Always-on SLA | **Do NOT enable without owner approval.** Only justified if Neon exceeds `5 GB` egress / `1 GB` storage continuously under `CONSERVE` or free hosts become unavailable. `Dockerfile` & `railway.toml` remain portable in repo. |

---

## Zero-Cost Operational Controls Built Into `edge-backend`

1. **Neon CU-Hour & Egress Protection (`ops/zero-cost-architecture`):**
   - [`src/notifications/edgeTelegram.js`](../src/notifications/edgeTelegram.js), [`src/execution/sandboxService.js`](../src/execution/sandboxService.js), [`src/evidence/shadowEvents.js`](../src/evidence/shadowEvents.js), and [`src/research/opportunityService.js`](../src/research/opportunityService.js) remain idle during closed nights/weekends so Neon Free hits its 5-minute auto-suspend cleanly (`~40 CU-hrs/mo` vs `100 CU-hrs` free limit).
   - [`src/health/keepAlive.js`](../src/health/keepAlive.js) `market` mode skips NSE 2026 & 2027 weekday holidays automatically.
   - [`src/health/freeTierQuota.js`](../src/health/freeTierQuota.js) exposes live estimates at `GET /api/v1/system/quota` & `/readyz`, alerts Telegram once per month at 75%/90% thresholds, and activates automatic **Graceful `CONSERVE` Mode** if quota nears exhaustion or Neon returns `HTTP 402`.
2. **Upstox API Bandwidth Savings:**
   - Weekly expiries are cached for 15 minutes per IST day in `server.js` (cuts `/v2/option/contract` overhead 30×, keeping Upstox well under 0.2% of free `50 req/sec` limits).
3. **Database Durability & Recovery:**
   - Additive covering index `edge_evidence_v1_type_recorded_idx`, `withDbRetry()`, clean `SIGTERM` drain, `/healthz` (DB-free liveness), and `/readyz` (PG ping).
4. **Zero-Downtime Switch & Rollback (< 2 Min):**
   - Keep Render untouched while validating any OCI/new zero-cost host on `/healthz`, `/readyz`, `/api/v1/system/quota`, and `/evidence/health`. Disable sandbox/Telegram on the old instance right before enabling on the new instance.
   - Roll back instantaneously by switching `EDGE-UI/config.js` (`<meta name="edge-backend-url">`) and GitHub variable `EDGE_BACKEND_URL` back to `https://edge-backend-r1ng.onrender.com` — zero DB schema rollback required.

---

## Required Environment Variables (Names Only — Zero Secret Values)

### Backend (`edge-backend` on Render Free or OCI Free)
- `PORT` (defaults to `10000`)
- `EDGE_ALLOWED_ORIGINS` (`https://edge-backend-mbcs.vercel.app,http://localhost:3000,capacitor://localhost,http://localhost`)
- `EDGE_KEEPALIVE`: **`market`** on Render Free (`750h` cap); **`off`** on OCI Always Free VM
- `EDGE_SANDBOX_OFF_SESSION_IDLE_MS` (optional, default `1800000` = `30m`)
- `EDGE_EVIDENCE_MODE` (`lightweight` recommended on 1 GB Neon Free)
- `EDGE_EVIDENCE_MEMORY_LIMIT` (default `250`)
- `EDGE_DATA_DATABASE_URL`, `EDGE_PUSH_DATABASE_URL`, `EDGE_PG_POOL_MAX` (`5`)
- `UPSTOX_ACCESS_TOKEN`, `EDGE_PUSH_OWNER_TOKEN`
- `EDGE_VAPID_PUBLIC_KEY`, `EDGE_VAPID_PRIVATE_KEY`, `EDGE_VAPID_SUBJECT`
- `EDGE_TELEGRAM_BOT_TOKEN`, `EDGE_TELEGRAM_CHAT_ID`
- `EDGE_SANDBOX_ENABLED`, `EDGE_AUTO_ARM`, `EDGE_SANDBOX_MONTHLY_GUARDIAN_ENABLED`, `EDGE_AUTOPILOT_ENABLED` (paper only), `EDGE_SHADOW_EVENTS_ENABLED`, `EDGE_OPPORTUNITY_REPORTS_ENABLED`
- Optional Cloudflare R2 Cold Backup (`$0` / 10 GB Free): `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`

### GitHub & Frontend
- GitHub Repo Variable: `EDGE_BACKEND_URL`
- Frontend (`EDGE-UI`): `<meta name="edge-backend-url">` + `config.js` + `vercel.json` `connect-src`
