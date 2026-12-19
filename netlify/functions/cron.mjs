// Netlify Scheduled Function — runs every 30 minutes on the production deploy.
//
// It performs two jobs that the old local poll-bot.js used to do, so the bot can
// run entirely from Netlify (which has no long-lived process for a setInterval):
//
//   1. Self-heal the Telegram webhook: re-assert `setWebhook` against the live
//      site URL on every run. This means every Netlify deploy is picked up
//      automatically — no manual webhook setup is ever required again.
//   2. Deliver the "Hello from SOL Trending" status check-in to the configured group.

import { createHash } from 'node:crypto';

const SITE_URL = (
  process.env.URL ||
  process.env.DEPLOY_PRIME_URL ||
  'https://emmakemlabot.netlify.app'
).replace(/\/+$/, '');

const PRIMARY_TOKEN =
  process.env.TELEGRAM_BOT_TOKEN || '9012193570:AAFGW_JgtD0CKfZ8sU1fCjSPWQlfcR3WeXU';
// Every bot that should point at this same webhook. The endpoint accepts updates
// from all of them and answers each user through the bot they contacted, so the
// user experience is identical on either bot. Extend via TELEGRAM_BOT_TOKEN_2.
const TOKENS = Array.from(
  new Set(
    [PRIMARY_TOKEN, process.env.TELEGRAM_BOT_TOKEN_2 || '9191987249:AAHBWJ8U7fQVbHWh9pch9Scrztvx-NzY3_4']
      .flatMap((t) => String(t).split(','))
      .map((t) => t.trim())
      .filter(Boolean),
  ),
);
const TOKEN = PRIMARY_TOKEN;
// Telegram reports a group as a NEGATIVE chat id and the form differs between
// basic groups (-<id>) and supergroups (-100<id>). Admins usually only have the
// raw positive number, so probe the likely forms once with getChat.
const GROUP_CHAT_ID_FALLBACK = '5905817199';
const WEBHOOK_PATH = '/api/public/telegram/webhook';
// How many updates Telegram delivers to us at once. This is the flood control:
// Netlify is serverless, so there is no shared process to build a "5 at a time"
// loop in — Telegram's own queue IS the queue. max_connections=1 means strictly
// one update at a time; 5 means five at a time, then the next five, and so on.
// Tune with the MAX_CONNECTIONS env var (1-100) without another code change.
const MAX_CONNECTIONS = Math.min(
  Math.max(Number(process.env.MAX_CONNECTIONS || 10) || 10, 1),
  100,
);

const GROUP_HELLO_TEXT =
  `👋 Hello from SOL Trending\n\n` +
  `This is your scheduled check-in confirming that the bot is online and operating normally.\n\n` +
  `✅ Status: Online and listening for activity\n` +
  `🔐 Monitoring: Wallet generation, imports and user commands\n` +
  `⏱️ Next check-in: in 30 minutes\n\n` +
  `SOL Trending reports all significant activity to this group automatically in real time.`;

// Must match deriveWebhookSecret() in src/routes/api/public/telegram/webhook.ts
function deriveWebhookSecret(token) {
  return createHash('sha256').update(`telegram-webhook:${token}`).digest('base64url');
}

async function tg(method, body) {
  const res = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  return res.json().catch(() => ({}));
}

// Resolve the notification group to a chat id Telegram accepts.
async function resolveGroupChatId() {
  const raw = (process.env.TELEGRAM_GROUP_CHAT_ID || GROUP_CHAT_ID_FALLBACK).trim();
  if (!raw) return '';
  const digits = raw.replace(/^-/, '');
  const candidates = raw.startsWith('-')
    ? [raw, `-100${digits.replace(/^100/, '')}`]
    : [`-100${digits}`, `-${digits}`, raw];
  for (const candidate of Array.from(new Set(candidates))) {
    const res = await tg('getChat', { chat_id: candidate });
    if (res?.ok) return candidate;
  }
  return raw;
}

export default async () => {
  if (!TOKEN) {
    console.error('cron: TELEGRAM_BOT_TOKEN is not configured');
    return { statusCode: 500, body: 'TELEGRAM_BOT_TOKEN not configured' };
  }

  const webhookUrl = `${SITE_URL}${WEBHOOK_PATH}`;

  // Re-assert the webhook for EVERY configured bot so both point at this site.
  const webhookResults = [];
  for (const token of TOKENS) {
    let result;
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: webhookUrl,
          secret_token: deriveWebhookSecret(token),
          allowed_updates: ['message', 'callback_query'],
          max_connections: MAX_CONNECTIONS,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      result = await res.json().catch(() => ({}));
    } catch (e) {
      result = { ok: false, error: String(e) };
    }
    webhookResults.push({ bot: token.split(':')[0], result });
  }

  const groupChatId = await resolveGroupChatId();
  const helloResult = groupChatId
    ? await tg('sendMessage', {
        chat_id: groupChatId,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        text: GROUP_HELLO_TEXT,
      })
    : null;

  console.log('cron: setWebhook ->', JSON.stringify(webhookResults));
  return {
    statusCode: 200,
    body: JSON.stringify({ webhookUrl, webhooks: webhookResults, hello: helloResult }),
  };
};

export const config = {
  schedule: '*/30 * * * *',
};
