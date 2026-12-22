/**
 * Per-visitor daily limits backed by the RATE_LIMIT KV namespace.
 *
 * Every limit fails closed: if the binding is missing or KV throws, the caller
 * gets `unavailable` and must refuse the request instead of running it unmetered.
 *
 * KV has no atomic increment, so requests sent at the same instant can each read
 * the same count. This bounds steady use, not a parallel burst.
 */

const DAY_SECONDS = 86400;

/**
 * The visitor's address, as used in limit keys. An IPv6 customer usually holds a
 * whole /64, so those addresses share one key.
 */
export function clientKey(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!ip.includes(':')) return ip;

  const [head, tail] = ip.toLowerCase().split('::');
  const groups = head ? head.split(':') : [];
  if (tail !== undefined) {
    const end = tail ? tail.split(':') : [];
    while (groups.length + end.length < 8) groups.push('0');
    groups.push(...end);
  }
  return groups.slice(0, 4).map(g => g.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

/**
 * Counts one use against today's limit (UTC day), before the work is done.
 * Returns 'ok', 'limited' or 'unavailable'.
 */
export async function takeDailyUse(request, env, name, max) {
  if (!env.RATE_LIMIT) {
    console.error('RATE_LIMIT KV binding is not available');
    return 'unavailable';
  }

  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const key = `${name}:${clientKey(request)}:${today}`;

  try {
    const used = parseInt(await env.RATE_LIMIT.get(key), 10) || 0;
    if (used >= max) return 'limited';
    await env.RATE_LIMIT.put(key, String(used + 1), { expirationTtl: DAY_SECONDS });
    return 'ok';
  } catch (err) {
    console.error('Rate limit check failed:', err);
    return 'unavailable';
  }
}
