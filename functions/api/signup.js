/**
 * Cloudflare Worker handler: POST /api/signup
 *
 * Collects waitlist emails for premium roasts.
 * Stores in KV: key = `signup:{email}`, value = JSON { email, timestamp }.
 * Duplicate signups return 200 without overwriting.
 *
 * Rate limit: 5 signups per IP per UTC day. The IP is only part of the limit's
 * own key, which expires after 24 hours; it is not kept with the email.
 */

import { takeDailyUse } from '../lib/rate-limit.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_CHARS = 254;
const MAX_SIGNUPS = 5;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

export async function handleSignup(request, env) {
  try {
    const body = await request.json();
    const email = (body.email || '').trim().toLowerCase();

    if (!email || email.length > MAX_EMAIL_CHARS || !EMAIL_RE.test(email)) {
      return new Response(
        JSON.stringify({ error: 'invalid_email', message: 'Please enter a valid email address.' }),
        { status: 400, headers: corsHeaders }
      );
    }

    const limit = await takeDailyUse(request, env, 'signup_ip', MAX_SIGNUPS);
    if (limit === 'limited') {
      return new Response(
        JSON.stringify({ error: 'rate_limited', message: 'Too many signups from your network today. Try again tomorrow.' }),
        { status: 429, headers: corsHeaders }
      );
    }
    if (limit !== 'ok') {
      return new Response(
        JSON.stringify({ error: 'unavailable', message: 'Signups are unavailable right now. Please try again later.' }),
        { status: 503, headers: corsHeaders }
      );
    }

    const kvKey = `signup:${email}`;
    const existing = await env.RATE_LIMIT.get(kvKey);
    if (existing) {
      return new Response(
        JSON.stringify({ success: true, message: "You're already on the list!" }),
        { status: 200, headers: corsHeaders }
      );
    }

    await env.RATE_LIMIT.put(kvKey, JSON.stringify({
      email,
      timestamp: new Date().toISOString(),
    }));

    return new Response(
      JSON.stringify({ success: true }),
      { status: 200, headers: corsHeaders }
    );
  } catch (err) {
    console.error('Signup error:', err);
    return new Response(
      JSON.stringify({ error: 'internal_error', message: 'Something went wrong. Please try again.' }),
      { status: 500, headers: corsHeaders }
    );
  }
}

export function handleSignupCors() {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}
