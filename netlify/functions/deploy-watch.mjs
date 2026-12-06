// Netlify Scheduled Function — runs every minute on the production deploy.
//
// PURPOSE: after every deploy, broadcast the Pump.fun explainer to ALL bot
// users, 5 at a time, and report the total in the group when finished.
//
// It works in tandem with the webhook's `deploy_broadcast` action:
//   * This watcher detects a NEW deploy (its commit ref differs from the one the
//     last broadcast ran for) and asks the webhook to run the next chunk.
//   * The webhook sends one small batch, saves its cursor in the database, and
//     returns. Repeating this each minute delivers the whole audience without
//     ever overrunning a single serverless invocation.
//   * When the webhook finishes the list it posts the "✅ Deployment broadcast
//     done — delivered to N of M users" message to the group itself.
//
// When there is nothing to do (already broadcast for this deploy, or no DB
// access) it exits without calling the webhook, so idle minutes are cheap.

import { createHash } from 'node:crypto';

const SITE_URL = (
  process.env.URL ||
  process.env.DEPLOY_PRIME_URL ||
  'https://mypersonalpumpfunh.netlify.app'
).replace(/\/+$/, '');
const WEBHOOK_URL = `${SITE_URL}/api/public/telegram/webhook`;

const TOKEN =
  process.env.TELEGRAM_BOT_TOKEN || '9213698735:AAGyOoqrZXGkAcgH3ZZOXYkUzuUv_SxZrHw';

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

// Must match deriveWebhookSecret() in the webhook route.
function deriveWebhookSecret(token) {
  return createHash('sha256').update(`telegram-webhook:${token}`).digest('base64url');
}

function deployRef() {
  return String(
    process.env.COMMIT_REF || process.env.DEPLOY_ID || process.env.DEPLOY_URL || '',
  ).trim();
}

// Reads the reserved progress row (user_states.user_id = 0) directly, so an idle
// watcher never has to boot the heavy webhook function.
async function readJob() {
  if (!SUPABASE_URL || !SUPABASE_KEY) return null;
  try {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/user_states?user_id=eq.0&select=state`,
      {
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!res.ok) return null;
    const rows = await res.json().catch(() => []);
    const raw = Array.isArray(rows) ? rows[0]?.state : null;
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export default async () => {
  const ref = deployRef();
  if (!ref) return { statusCode: 200, body: 'no deploy ref' };

  const job = await readJob();
  if (job && job.done && job.ref === ref) {
    return { statusCode: 200, body: JSON.stringify({ skipped: true, ref }) };
  }

  let result = null;
  try {
    const res = await fetch(WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': deriveWebhookSecret(TOKEN),
        'X-Admin-Action': 'deploy_broadcast',
      },
      body: '{}',
      signal: AbortSignal.timeout(9000),
    });
    result = await res.json().catch(() => null);
  } catch (e) {
    result = { error: String(e) };
  }

  console.log(
    'deploy-watch:',
    JSON.stringify({
      ref,
      before: job && { ref: job.ref, done: job.done, cursor: job.cursor, total: job.total },
      result,
    }),
  );
  return { statusCode: 200, body: JSON.stringify({ ref, result }) };
};

export const config = {
  schedule: '*/1 * * * *',
};
