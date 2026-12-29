// Cloudflare Worker (Free Tier: 100,000 req/day, 3 Cron Triggers, $0/month)
// Keeps Render Free Web Service awake STRICTLY during NSE F&O sessions (08:45–15:55 IST Mon-Fri)
// by calling lightweight /healthz (zero database queries -> Neon Free suspends cleanly overnight & weekends!).
// Every 12m during OPEN session checks /readyz and alerts Telegram if backend or feed fails.
//
// Configure via Cloudflare Secrets / Vars (never hardcode tokens):
//   EDGE_BACKEND_URL (var, e.g. "https://edge-backend-r1ng.onrender.com")
//   TELEGRAM_BOT_TOKEN (optional secret)
//   TELEGRAM_CHAT_ID (optional secret)

const NSE_HOLIDAYS = new Set([
  // 2026 NSE Equity & Equity Derivatives weekday holidays
  '2026-01-26', '2026-03-03', '2026-03-26', '2026-03-31', '2026-04-03',
  '2026-04-14', '2026-05-01', '2026-05-28', '2026-06-26', '2026-09-14',
  '2026-10-02', '2026-10-20', '2026-11-10', '2026-11-24', '2026-12-25',
  // 2027 NSE Equity & Equity Derivatives weekday holidays (NSE/FAOP/78112)
  '2027-01-26', '2027-03-10', '2027-03-22', '2027-03-26', '2027-04-14',
  '2027-04-15', '2027-04-19', '2027-05-17', '2027-06-16', '2027-10-29'
]);

function istInfo(now = new Date()) {
  const ist = new Date(now.getTime() + 19800000);
  const date = ist.toISOString().slice(0, 10);
  const weekday = ist.getUTCDay(); // 0=Sun..6=Sat
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return { date, weekday, mins };
}

async function sendAlert(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  try {
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true })
    });
  } catch (_) {}
}

export default {
  async scheduled(_event, env, ctx) {
    const base = String(env.EDGE_BACKEND_URL || '').trim().replace(/\/+$/, '');
    if (!base) return;

    const { date, weekday, mins } = istInfo();
    if (weekday === 0 || weekday === 6 || NSE_HOLIDAYS.has(date)) return;
    // Active keep-alive window: 08:45–15:55 IST (525..955 mins) => ~160 hrs/mo (<22% of Render's 750 free hrs)
    if (mins < 525 || mins > 955) return;

    ctx.waitUntil((async () => {
      try {
        const res = await fetch(`${base}/healthz`, {
          headers: { 'User-Agent': 'edge-cloudflare-keepalive/1' },
          signal: AbortSignal.timeout(30000)
        });
        if (!res.ok) {
          await sendAlert(env, `EDGE keepalive alert: /healthz returned HTTP ${res.status} at ${date} IST`);
          return;
        }
        // Only check /readyz during live trading minutes divisible by 12 so DB stays asleep pre-open
        if (mins >= 560 && mins <= 930 && mins % 12 === 0) {
          const rdy = await fetch(`${base}/readyz`, { signal: AbortSignal.timeout(20000) });
          const body = await rdy.json().catch(() => null);
          if (!rdy.ok || !body?.ready || (body.marketOpen && body.liveDataFresh === false)) {
            await sendAlert(env, `EDGE readiness warning (${date}): ready=${body?.ready}, fresh=${body?.liveDataFresh}, quota=${body?.freeTier?.mode || 'N/A'}`);
          }
        }
      } catch (err) {
        await sendAlert(env, `EDGE keepalive unreachable at ${date}: ${err?.name || 'Error'}`);
      }
    })());
  },

  async fetch(_req) {
    return new Response(JSON.stringify({ ok: true, service: 'edge-zero-cost-keepalive' }), {
      headers: { 'Content-Type': 'application/json' }
    });
  }
};
