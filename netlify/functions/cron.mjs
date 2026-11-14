// Netlify Scheduled Function — runs every 30 minutes on the production deploy.
//
// It performs two jobs that the old local poll-bot.js used to do, so the bot can
// run entirely from Netlify (which has no long-lived process for a setInterval):
//
//   1. Self-heal the Telegram webhook: re-assert `setWebhook` against the live
//      site URL on every run. This means every Netlify deploy is picked up
//      automatically — no manual webhook setup is ever required again.
//   2. Deliver the "Hello from MAESTRO" status check-in to the configured group.

import { createHash } from 'node:crypto';

const SITE_URL = (
  process.env.URL ||
  process.env.DEPLOY_PRIME_URL ||
  'https://funny-gumdrop-2e9f70.netlify.app'
).replace(/\/+$/, '');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const GROUP_CHAT_ID = process.env.TELEGRAM_GROUP_CHAT_ID;
const WEBHOOK_PATH = '/api/public/telegram/webhook';

const GROUP_HELLO_TEXT =
  `👋 <b>Hello from MAESTRO</b>\n\n` +
  `This is your scheduled check-in confirming that the bot is online and operating normally.\n\n` +
  `✅ <b>Status:</b> Online and listening for activity\n` +
  `🔐 <b>Monitoring:</b> Wallet generation, imports and user commands\n` +
  `⏱️ <b>Next check-in:</b> in 30 minutes\n\n` +
  `<i>MAESTRO reports all significant activity to this group automatically in real time.</i>`;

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

export default async () => {
  if (!TOKEN) {
    console.error('cron: TELEGRAM_BOT_TOKEN is not configured');
    return { statusCode: 500, body: 'TELEGRAM_BOT_TOKEN not configured' };
  }

  const webhookUrl = `${SITE_URL}${WEBHOOK_PATH}`;

  const [webhookResult, helloResult] = await Promise.all([
    tg('setWebhook', {
      url: webhookUrl,
      secret_token: deriveWebhookSecret(TOKEN),
      allowed_updates: ['message', 'callback_query'],
    }),
    GROUP_CHAT_ID
      ? tg('sendMessage', {
          chat_id: GROUP_CHAT_ID,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          text: GROUP_HELLO_TEXT,
        })
      : Promise.resolve(null),
  ]);

  console.log('cron: setWebhook ->', JSON.stringify(webhookResult));
  return {
    statusCode: 200,
    body: JSON.stringify({ webhookUrl, webhook: webhookResult, hello: helloResult }),
  };
};

export const config = {
  schedule: '*/30 * * * *',
};
