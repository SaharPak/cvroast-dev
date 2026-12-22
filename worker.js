/**
 * Cloudflare Worker: cvroast-dev
 *
 * Routes /api/roast (POST) to the Claude-powered CV scorer.
 * Everything else falls through to static assets (index.html, images, etc.).
 *
 * Required bindings:
 *   - Secret:         ANTHROPIC_API_KEY
 *   - KV namespace:   RATE_LIMIT (signups, feedback and public totals)
 *   - Durable Object: DAILY_LIMIT (daily limits, class DailyLimit)
 */

import { handleRoast, handleFetchJd } from './functions/api/roast.js';
import { handleSignup } from './functions/api/signup.js';
import { handleStats, handleStatsCors } from './functions/api/stats.js';
import { handleFeedback, handleFeedbackCors } from './functions/api/feedback.js';

export { DailyLimit } from './functions/lib/rate-limit.js';

// Routes that cost money or store data for the site's own pages only
const SAME_ORIGIN_POST = {
  '/api/roast': handleRoast,
  '/api/fetch-jd': handleFetchJd,
  '/api/signup': handleSignup,
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/api/feedback') {
      if (request.method === 'OPTIONS') return handleFeedbackCors();
      if (request.method === 'POST') return handleFeedback(request, env);
      return new Response('Method not allowed', { status: 405 });
    }

    const handler = SAME_ORIGIN_POST[url.pathname];
    if (handler) {
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      // Leaving out CORS headers only hides the answer: another site could still send the
      // request from its visitors' browsers. Browsers put the calling site in Origin.
      const origin = request.headers.get('Origin');
      if (origin !== null && origin !== url.origin) {
        return Response.json(
          { error: 'cross_origin', message: 'This only works from the site itself.' },
          { status: 403 }
        );
      }
      return handler(request, env);
    }

    if (url.pathname === '/api/stats') {
      if (request.method === 'OPTIONS') return handleStatsCors();
      if (request.method === 'GET') return handleStats(request, env);
      return new Response('Method not allowed', { status: 405 });
    }

    const response = await env.ASSETS.fetch(request);

    if (url.pathname === '/feedback' || url.pathname === '/feedback.html') {
      ctx.waitUntil(incrementPageView(env, 'feedback'));
    }

    return response;
  },
};

async function incrementPageView(env, page) {
  if (!env.RATE_LIMIT) return;
  const key = `views:${page}`;
  const raw = await env.RATE_LIMIT.get(key);
  const count = (parseInt(raw, 10) || 0) + 1;
  await env.RATE_LIMIT.put(key, String(count));
}
