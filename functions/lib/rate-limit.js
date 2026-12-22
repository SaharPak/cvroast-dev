import { DurableObject } from 'cloudflare:workers';

/**
 * Daily limits, each counted by its own DailyLimit Durable Object.
 *
 * All requests for one counter go to the same object, wherever they arrive, so the
 * count is exact even when requests are sent at the same instant.
 *
 * Every limit fails closed: if the binding is missing or the object throws, the caller
 * gets `unavailable` and must refuse the request instead of running it unmetered.
 */

const DAY_MS = 86400000;

export class DailyLimit extends DurableObject {
  /** Counts one use if fewer than `max` were taken today (UTC). Returns whether it was. */
  async take(max) {
    const { storage } = this.ctx;
    const day = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    const saved = storage.kv.get('uses');
    const used = saved?.day === day ? saved.count : 0;
    if (used >= max) return false;

    // No await between the read and this write, so no other request can run in between
    storage.kv.put('uses', { day, count: used + 1 });
    if (used === 0) await storage.setAlarm(Date.now() + DAY_MS);
    return true;
  }

  /** Clears the counter a day after the first use of the last day it was used. */
  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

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

async function take(env, key, max) {
  if (!env.DAILY_LIMIT) {
    console.error('DAILY_LIMIT Durable Object binding is not available');
    return 'unavailable';
  }
  try {
    return (await env.DAILY_LIMIT.getByName(key).take(max)) ? 'ok' : 'limited';
  } catch (err) {
    console.error('Rate limit check failed:', err);
    return 'unavailable';
  }
}

/**
 * Counts one use against the visitor's limit for today (UTC day), before the work is
 * done. Returns 'ok', 'limited' or 'unavailable'.
 */
export function takeDailyUse(request, env, name, max) {
  return take(env, `${name}:${clientKey(request)}`, max);
}

/** The same, for a limit shared by all visitors. */
export function takeSharedDailyUse(env, name, max) {
  return take(env, `${name}:everyone`, max);
}
