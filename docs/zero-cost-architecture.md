# EDGE 2.0 — Zero-Cost First Infrastructure Architecture ($0/month)

**Objective:** Operate EDGE reliably across live NSE F&O trading sessions (`09:15–15:40 IST`, Mon–Fri) with **zero recurring monthly expenditure ($0/month)**, zero automatic billing surprises, and full data/safety preservation.

---

## 1. Verified 2026 Free-Tier Resource Inventory

| Component | Free Option A (Zero Credit Card) | Free Option B (Card Verification / Always Free) | Hard Limits Verified (Dec 2026) | EDGE Actual Expected Usage |
| :--- | :--- | :--- | :--- | :--- |
| **Backend Compute** | **Render Free Web Service** + **Cloudflare Worker Keep-Alive** | **Oracle Cloud (OCI) Always Free** (`Mumbai`/`Hyderabad`, `2× E2.1.Micro` 1 GB RAM or `Ampere A1` 2 OCPU / 12 GB RAM) | Render Free: `750 hrs/mo`, `100 GB egress`, spins down after `15m` idle.<br>Cloudflare Free: `100k req/day`, `3 crons`.<br>OCI Free: `24×7` no sleep, `200 GB disk`, `10 TB egress`. | Render (`EDGE_KEEPALIVE=market` + CF `08:45–15:55 IST` Mon–Fri) = **~160–175 hrs/mo (~23% of 750h)**.<br>CF Worker = ~2,300 req/mo (~0.002%/day). |
| **PostgreSQL DB** | **Neon Free Plan** (existing DB preserved) | Self-hosted PG on OCI 200 GB disk **OR** keep **Neon Free** | Neon Free (Dec 2026): **100 CU-hours/project/mo** (`0.25 CU` = `400h`; 5m auto-suspend), **1 GB storage/project**, **5 GB public egress/project/mo** (`HTTP 402` if exceeded). | With `ops/zero-cost-architecture` overnight/weekend DB sleep fixes: **~160 active hrs/mo = ~40 CU-hrs/mo (40%)**, **~150–300 MB egress/mo (<6%)**. |
| **Cold Backup** | **Cloudflare R2 Free** (already supported by `evidenceArchive.js`) | Git / R2 / Neon snapshots | R2 Free: **10 GB/mo**, **1M Class A writes**, **10M Class B reads**, **$0 egress**. | `< 50 MB` compressed NDJSON backups; zero egress fee. |
| **Frontend Hosting** | **Vercel Hobby Free** (`EDGE-UI`) | Vercel Hobby / Cloudflare Pages Free | Vercel Hobby: **100 GB bandwidth/mo**, global CDN, auto SSL. | ~1–2 GB/mo single-operator dashboard traffic. |
| **CI & Monitoring** | **GitHub Actions** (public repo) + **Cloudflare Worker** | Same | GitHub public repos: **unlimited free runner minutes** (`$0`). | Scheduled health checks & syntax/regression suites. |
| **Market Data & Execution** | **Upstox Standard API** (`$0`) | Same | Free tier: **50 req/sec** standard REST, option chains, market feed. | ~0.1 req/sec (30s poll cadence + 15m expiry caching = < 0.2% of limit). |
| **Alerts & Push** | **Telegram Bot API (`$0`)** + **Web Push VAPID (`$0`)** | Same | Unmetered standard bot/VAPID alerts. | Rate-limited transaction alerts only. |

**Platforms Explicitly Excluded (Checked Dec 2026):**
- **Koyeb Free:** Requires subscribing to `$29/mo` Pro for new accounts since Feb 2026.
- **Fly.io Free:** Retired legacy free tier for new orgs (`~$2+/mo` minimum + card).
- **Railway:** Temporary/trial credits only; `$5/mo` Hobby minimum once trial expires.
- **GCP `e2-micro` Always Free:** Only US regions (~200ms+ latency to Mumbai) and strictly **1 GB/mo egress cap** (overage triggers charges). Not recommended over Render+CF or OCI Mumbai.

---

## 2. Why Free Hosting & DB Failed Previously (And How We Fixed It)

1. **GitHub Actions cron alone could not keep Render Free awake:** GitHub Actions scheduled cron runs frequently delay 10–30+ minutes at `:00/:05` boundaries — longer than Render's 15-minute idle threshold — and internal `EDGE_KEEPALIVE=always` consumed ~744/750 monthly hours (failing after a cold sleep).
   - **Solution:** Pair Render `EDGE_KEEPALIVE=market` (now holiday-aware!) with a free deterministic **Cloudflare Worker Cron Trigger** ([`scripts/cloudflare-keepalive-worker.js`](../scripts/cloudflare-keepalive-worker.js)) running every 4 minutes strictly during **`08:45–15:55 IST` Mon–Fri (non-holidays)** against `/healthz` (`~160 hrs/mo` = 21% of 750h).
2. **Background timers woke Neon Free 24×7 (Exceeding 100 CU-hours/mo!):**
   Neon Free auto-suspends ONLY after **5 full minutes with zero SQL queries**. Four loops previously sent queries every 2–60 seconds even at 3 AM and on Sundays:
   - [`src/notifications/edgeTelegram.js`](../src/notifications/edgeTelegram.js): ran `store.checkpoint` + `store.claim` every 5s 24×7 -> gated idle off-hours background ticks to 30m when `CLOSED` and queues empty (keeping opening `08:45–09:45` & closing summary `15:25–16:40` windows immediate).
   - [`src/execution/sandboxService.js`](../src/execution/sandboxService.js): called `store.read()` every 2–5s even when disarmed/out-of-session -> caches flat off-session state cleanly (invalidated immediately by `/arm`, `/stop`, `/ack-halt`, `/policy`, `/resolve`) and uses a `30m` out-of-session idle recheck while keeping open-session reads live.
   - [`src/evidence/shadowEvents.js`](../src/evidence/shadowEvents.js): locked `edge_shadow_cursor_v1 FOR UPDATE` every 60s while `CLOSED` -> tracks `closedIdle` to stop Postgres locks once open shadow events settle.
   - [`src/research/opportunityService.js`](../src/research/opportunityService.js): refreshed source every 60s (`cache` TTL 30s) -> added `cacheDirty` tracking, `15m` quiet-hour TTL, and `CONSERVE` auto-pause.
3. **Upstox Expiry Bandwidth & Quota Monitoring:**
   - Added 15-minute per-IST-day cache for Upstox `/v2/option/contract` expiries in `server.js` (cuts contract download overhead ~30×).
   - Added [`src/health/freeTierQuota.js`](../src/health/freeTierQuota.js) tracking estimated Neon CU-hours, public egress MB, `pg_database_size` (sampled strictly at boot & active 6h intervals, never waking a suspended DB!), Render awake hours, and Upstox req/s -> exposed at `GET /api/v1/system/quota` & `/readyz`, firing Telegram warnings at 75%/90% and entering **Graceful `CONSERVE` Degradation** automatically at `>=90%` or HTTP `402`/quota errors.

---

## 3. Recommended Zero-Cost Deployment Topologies

### Path A (Zero Credit Card Required — Activate Immediately on Current Accounts)
1. **Render Web Service (`$0/mo` Free tier):**
   - Set environment variables:
     - `EDGE_KEEPALIVE=market`
     - `EDGE_SANDBOX_OFF_SESSION_IDLE_MS=1800000`
     - `EDGE_EVIDENCE_MODE=lightweight` *(keeps `edge_evidence_v1` compact inside Neon's 1 GB ceiling)*
2. **Cloudflare Worker (`$0/mo` Free account — no credit card required):**
   - Deploy [`scripts/cloudflare-keepalive-worker.js`](../scripts/cloudflare-keepalive-worker.js) using [`scripts/wrangler.keepalive.toml.example`](../scripts/wrangler.keepalive.toml.example) via free Wrangler CLI (`npx wrangler login && npx wrangler deploy`).
   - Optionally add `TELEGRAM_BOT_TOKEN` & `TELEGRAM_CHAT_ID` as Worker Secrets for zero-cost outage alerts.
   - Important: Because the Worker hits **`/healthz`** (zero DB queries), Render wakes at `08:45 IST` while **Neon stays suspended until `09:00–09:15 IST`** (saving Neon CU-hours!).
3. **Neon PostgreSQL (`$0/mo` Free plan):** Keep existing Neon DB cleanly. Avoid pointing `/readyz` at fast crons (only sample `/readyz` sparsely inside open market hours or manually).

### Path B (True 24×7 Always-On `$0/mo` Upgrade — Best Long-Term Stability if Card Verification Is Available)
If you want **zero cold starts**, **single-digit ms latency to Upstox Mumbai**, and **unlimited 24×7 runtime**:
1. Create an **Oracle Cloud (OCI) Free Tier** account in **Mumbai (`ap-mumbai-1`)** or **Hyderabad (`ap-hyderabad-1`)**.
   - **Billing Lock Safety:** Stay strictly on **Free Tier** (do NOT click "Upgrade to Paid Account"), AND set an OCI Budget Alert at `0.01 USD` so zero surprises can occur.
   - **Provision VM:** Use `VM.Standard.E2.1.Micro` (1 OCPU, 1 GB RAM, x86 — provisions immediately even when Ampere A1 Free capacity in India is exhausted!) OR `VM.Standard.A1.Flex` (`<= 2 OCPUs, 12 GB RAM` Always Free limit verified Dec 2026).
2. Bootstrap VM securely with [`deploy/oci-always-free-setup.sh`](../deploy/oci-always-free-setup.sh) and [`deploy/edge-backend.service`](../deploy/edge-backend.service).
3. Expose HTTPS cleanly for **`$0/mo`** using **Cloudflare Tunnel (`cloudflared`)** on a free Cloudflare domain/subdomain (or Caddy + DuckDNS), then set `EDGE_PUBLIC_URL` + `EDGE_ALLOWED_ORIGINS` and switch `EDGE-UI/config.js` + `EDGE_BACKEND_URL`.
   - **Preventing OCI 7-Day Idle Reclamation:** OCI only reclaims Always Free VMs if 95th-percentile CPU < 20% **AND** Network < 20% **AND** (on A1) Memory < 20% over 7 days. On `E2.1.Micro`, keeping normal polling or checking OCI console metrics weekly prevents reclamation, and keep Neon Free (plus `R2` archive backup) as external durable backup so even VM termination loses zero data.

---

## 4. When (If Ever) Minimal Paid Infrastructure Would Become Unavoidable

No paid upgrade is required today. A paid spend (`\$5–\$7/mo`) should ONLY be considered (with explicit owner approval) if one of these verified thresholds is genuinely breached:
1. Neon historical `edge_evidence_v1` storage reaches **~900+ MB of 1 GB** and archiving old rows off to Cloudflare R2 Free (`10 GB free`) is not desired (or `> 5 GB/mo` DB egress occurs consistently even under `WINDOWED_LATEST` + `CONSERVE` mode).
2. Both Render Free + Cloudflare Worker external keep-alive AND OCI Always Free Tier prove unavailable due to provider policy changes or card verification rejection, making a `\$5–\$7/mo` continuous host strictly necessary for NSE session uptime.
