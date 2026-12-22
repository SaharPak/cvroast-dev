/**
 * Runs the Worker's API routes against in-memory storage and a stubbed network.
 * Nothing here reaches the internet or the model API.
 *
 * Run with: node --test test/*.test.mjs   (Node 22.15 or newer)
 */

import { beforeEach, afterEach, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

// Node has no cloudflare:workers module; the Worker only needs its base class
const WORKERS_MODULE = `data:text/javascript,${encodeURIComponent(
  'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }'
)}`;
registerHooks({
  resolve: (name, context, next) =>
    name === 'cloudflare:workers' ? { url: WORKERS_MODULE, shortCircuit: true } : next(name, context),
});
const { default: worker, DailyLimit } = await import('../worker.js');

const MODEL_HOST = 'api.anthropic.com';
const DNS_HOST = 'cloudflare-dns.com';
const PUBLIC_IP = '93.184.215.14';
const CV = 'Built and shipped things. '.repeat(20);
const JOB_PAGE = `<html><head><style>p{}</style><script>track()</script></head>
  <body><nav>Menu</nav><h1>Data Engineer</h1><p>Build pipelines &amp; dashboards for a growing team in Berlin.</p></body></html>`;

function makeKv() {
  const data = new Map();
  return {
    data,
    async get(key) { return data.has(key) ? data.get(key) : null; },
    async put(key, value) { data.set(key, value); },
  };
}

/** A namespace of real DailyLimit objects, reached asynchronously as they are in production. */
function makeLimits() {
  const objects = new Map();
  return {
    objects,
    getByName(name) {
      if (!objects.has(name)) {
        const data = new Map();
        const storage = {
          data,
          alarm: null,
          kv: { get: key => data.get(key), put: (key, value) => { data.set(key, value); } },
          async setAlarm(time) { storage.alarm = time; },
          async deleteAll() { data.clear(); storage.alarm = null; },
        };
        objects.set(name, new DailyLimit({ storage }, {}));
      }
      return {
        async take(max) {
          await new Promise(resolve => setImmediate(resolve));
          return objects.get(name).take(max);
        },
      };
    },
  };
}

const page = (body, type = 'text/html; charset=utf-8', headers = {}) =>
  new Response(body, { headers: { 'Content-Type': type, ...headers } });
const redirect = to => new Response(null, { status: 302, headers: { Location: to } });

let env, calls, dns, pages, model;

beforeEach(() => {
  env = { RATE_LIMIT: makeKv(), DAILY_LIMIT: makeLimits(), ANTHROPIC_API_KEY: 'test-key' };
  calls = [];
  dns = {};   // host -> [addresses]; anything not listed resolves to PUBLIC_IP
  pages = {}; // url -> () => Response
  model = () => Response.json({ content: [{ text: '## Score: 3.0/5' }], usage: { input_tokens: 10, output_tokens: 5 } });

  mock.method(console, 'error', () => {});
  mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    calls.push(url.href);
    if (url.hostname === MODEL_HOST) return model(init);
    if (url.hostname === DNS_HOST) {
      const v6 = url.searchParams.get('type') === 'AAAA';
      const ips = dns[url.searchParams.get('name')] || [PUBLIC_IP];
      return Response.json({
        Answer: ips.filter(ip => ip.includes(':') === v6).map(data => ({ type: v6 ? 28 : 1, data })),
      });
    }
    if (pages[url.href]) return pages[url.href](init);
    throw new Error(`Unexpected request to ${url.href}`);
  });
});

afterEach(() => mock.restoreAll());

async function post(path, body, ip = '198.51.100.7', headers = {}) {
  const res = await worker.fetch(new Request(`https://cvroast.dev${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, ...headers },
    body: JSON.stringify(body),
  }), env, {});
  return { status: res.status, headers: res.headers, body: await res.json() };
}

const roast = (extra, ip) => post('/api/roast', { cv_text: CV, ...extra }, ip);
const fetchJd = (url, ip) => post('/api/fetch-jd', { url }, ip);
const signup = (email, ip) => post('/api/signup', { email }, ip);
const modelCalls = () => calls.filter(u => u.includes(MODEL_HOST)).length;
const pageCalls = () => calls.filter(u => !u.includes(MODEL_HOST) && !u.includes(DNS_HOST));
const uses = key => env.DAILY_LIMIT.objects.get(key)?.ctx.storage.data.get('uses')?.count ?? 0;
const count = (results, status) => results.filter(r => r.status === status).length;

// --- /api/roast ---

test('roast: the use is recorded before the model is called', async () => {
  let recordedAtCall;
  const answer = model;
  model = () => { recordedAtCall = [uses('roast:198.51.100.7'), uses('roast:everyone')]; return answer(); };
  assert.equal((await roast()).status, 200);
  assert.deepEqual(recordedAtCall, [1, 1]);
});

test('roast: three a day, then 429 with a working link and no model call', async () => {
  for (let i = 0; i < 3; i++) assert.equal((await roast()).status, 200);
  const fourth = await roast();
  assert.equal(fourth.status, 429);
  assert.match(fourth.body.message, /github\.com\/SaharPak\/cvroast-dev$/);
  assert.equal(modelCalls(), 3);
  assert.equal((await roast({}, '198.51.100.8')).status, 200);
});

test('roast: a parallel burst from one address gets three', async () => {
  const results = await Promise.all(Array.from({ length: 20 }, () => roast()));
  assert.equal(count(results, 200), 3);
  assert.equal(count(results, 429), 17);
  assert.equal(modelCalls(), 3);
  assert.equal(uses('roast:everyone'), 3); // refused requests do not use up the shared limit
});

test('roast: a parallel burst from many addresses stops at the shared daily limit', async () => {
  const results = await Promise.all(Array.from({ length: 230 }, (_, i) => roast({}, `203.0.113.${i}`)));
  assert.equal(count(results, 200), 200);
  assert.equal(count(results, 503), 30);
  assert.equal(modelCalls(), 200);
});

test('roast: the limits start again the next UTC day, and old counters are cleared', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T23:59:00Z') });
  for (let i = 0; i < 3; i++) assert.equal((await roast()).status, 200);
  assert.equal((await roast()).status, 429);
  const { storage } = env.DAILY_LIMIT.objects.get('roast:198.51.100.7').ctx;
  assert.equal(new Date(storage.alarm).toISOString(), '2026-01-02T23:59:00.000Z');

  mock.timers.setTime(Date.parse('2026-01-02T00:00:00Z'));
  for (let i = 0; i < 3; i++) assert.equal((await roast()).status, 200);
  assert.equal((await roast()).status, 429);
  assert.equal(new Date(storage.alarm).toISOString(), '2026-01-03T00:00:00.000Z');

  await env.DAILY_LIMIT.objects.get('roast:198.51.100.7').alarm();
  assert.equal(storage.data.size, 0);
  mock.timers.reset();
});

test('roast: failed model calls still count', async () => {
  model = () => new Response('overloaded', { status: 529 });
  for (let i = 0; i < 3; i++) assert.equal((await roast()).status, 502);
  assert.equal((await roast()).status, 429);
  assert.equal(modelCalls(), 3);
});

test('roast: refuses to run without a working rate limit', async () => {
  const limits = env.DAILY_LIMIT;
  const broken = { take: async () => { throw new Error('Object unavailable'); } };
  for (const binding of [
    undefined,
    { getByName: () => broken },
    { getByName: () => { throw new Error('Object unavailable'); } },
    { getByName: name => (name === 'roast:everyone' ? broken : limits.getByName(name)) },
  ]) {
    env.DAILY_LIMIT = binding;
    assert.equal((await roast()).status, 503);
  }
  assert.equal(modelCalls(), 0);
});

test('roast: caps the job description, and rejected input costs nothing', async () => {
  const tooLong = await roast({ jd_text: 'x'.repeat(20001) });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body.error, 'jd_too_long');
  assert.equal((await roast({ cv_text: 'short' })).status, 400);
  assert.equal(modelCalls(), 0);
  assert.equal(env.DAILY_LIMIT.objects.size, 0);
  assert.equal((await roast({ jd_text: 'x'.repeat(20000) })).status, 200);
});

test('roast: a failed stats write does not lose the paid result', async () => {
  const { put } = env.RATE_LIMIT;
  env.RATE_LIMIT.put = async (key, ...rest) => {
    if (key.startsWith('stats:')) throw new Error('KV down');
    return put(key, ...rest);
  };
  const res = await roast();
  assert.equal(res.status, 200);
  assert.match(res.body.markdown, /Score/);
});

test('roast: addresses in one IPv6 /64 share a limit', async () => {
  for (const ip of ['2001:db8:1:2::1', '2001:db8:1:2:aaaa::2', '2001:0db8:0001:0002:ffff:0:0:3']) {
    assert.equal((await roast({}, ip)).status, 200);
  }
  assert.equal((await roast({}, '2001:db8:1:2::9')).status, 429);
  assert.equal((await roast({}, '2001:db8:1:3::9')).status, 200);
});

// --- /api/fetch-jd ---

test('fetch-jd: returns the readable text of a public page', async () => {
  pages['https://jobs.acme.com/1'] = () => page(JOB_PAGE);
  const res = await fetchJd('https://jobs.acme.com/1');
  assert.equal(res.status, 200);
  assert.equal(res.body.text, 'Data Engineer Build pipelines & dashboards for a growing team in Berlin.');
});

test('fetch-jd: rejects non-public addresses without any request', async () => {
  for (const url of [
    'http://localhost/', 'http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://10.0.0.5/',
    'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'http://[::ffff:10.0.0.1]/', 'http://8.8.8.8/',
    'http://router/', 'http://db.internal/', 'http://nas.local./', 'http://x.localhost/',
    'https://jobs.acme.com:8443/', 'https://user:pw@jobs.acme.com/',
  ]) {
    const res = await fetchJd(url, url); // a fresh limit for each case
    assert.equal(res.body.error, 'blocked_host', url);
    assert.equal(res.status, 400, url);
  }
  assert.deepEqual(calls, []);
  assert.equal((await fetchJd('ftp://jobs.acme.com/')).body.error, 'invalid_url');
});

test('fetch-jd: rejects names that resolve to a private address', async () => {
  const cases = {
    'a.acme.com': ['127.0.0.1'], 'b.acme.com': ['169.254.169.254'], 'c.acme.com': ['100.64.0.1'],
    'd.acme.com': ['172.31.255.255'], 'e.acme.com': ['fd00::1'], 'f.acme.com': ['fe80::1'],
    'g.acme.com': ['::ffff:10.0.0.1'], 'h.acme.com': ['2002:a00:1::'], 'i.acme.com': [PUBLIC_IP, '192.168.1.1'],
    'j.acme.com': [],
  };
  Object.assign(dns, cases);
  for (const host of Object.keys(cases)) {
    assert.equal((await fetchJd(`https://${host}/`)).body.error, 'blocked_host', host);
  }
  assert.deepEqual(pageCalls(), []);

  Object.assign(dns, { 'k.acme.com': ['172.32.0.1', '2606:4700::1111'] });
  pages['https://k.acme.com/'] = () => page(JOB_PAGE);
  assert.equal((await fetchJd('https://k.acme.com/')).status, 200);
});

test('fetch-jd: checks every redirect', async () => {
  dns['inside.acme.com'] = ['10.1.2.3'];
  pages['https://acme.com/ip'] = () => redirect('http://169.254.169.254/');
  pages['https://acme.com/dns'] = () => redirect('https://inside.acme.com/');
  pages['https://acme.com/file'] = () => redirect('file:///etc/passwd');
  pages['https://acme.com/loop'] = () => redirect('/loop');
  pages['https://acme.com/ok'] = () => redirect('/job');
  pages['https://acme.com/job'] = () => page(JOB_PAGE);

  assert.equal((await fetchJd('https://acme.com/ip')).body.error, 'blocked_host');
  assert.equal((await fetchJd('https://acme.com/dns')).body.error, 'blocked_host');
  assert.equal((await fetchJd('https://acme.com/file')).body.error, 'invalid_url');
  assert.ok(pageCalls().every(u => u.startsWith('https://acme.com/')));

  calls.length = 0;
  assert.equal((await fetchJd('https://acme.com/loop')).body.error, 'too_many_redirects');
  assert.equal(pageCalls().length, 5);
  assert.equal((await fetchJd('https://acme.com/ok')).status, 200);
});

test('fetch-jd: only reads text pages', async () => {
  for (const type of ['application/pdf', 'image/png', 'application/json', 'application/octet-stream', '']) {
    pages['https://acme.com/f'] = () => page(JOB_PAGE, type);
    assert.equal((await fetchJd('https://acme.com/f')).body.error, 'unsupported_type', type);
  }
  pages['https://acme.com/t'] = () => page('Requires C++ and x < 3 years, y > 2 years of distributed systems work.', 'text/plain');
  assert.match((await fetchJd('https://acme.com/t')).body.text, /x < 3 years, y > 2/);
});

test('fetch-jd: stops at the size cap', async () => {
  pages['https://acme.com/declared'] = () => page('x', 'text/html', { 'Content-Length': '99999999' });
  assert.equal((await fetchJd('https://acme.com/declared')).body.error, 'too_large');

  let sent = 0;
  pages['https://acme.com/endless'] = () => page(new ReadableStream({
    pull(c) { sent += 65536; c.enqueue(new Uint8Array(65536).fill(97)); },
  }));
  assert.equal((await fetchJd('https://acme.com/endless')).body.error, 'too_large');
  assert.ok(sent < 3 * 1024 * 1024, `read ${sent} bytes`);
});

test('fetch-jd: the deadline covers the body, not just the headers', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  let bodyStarted;
  const started = new Promise(resolve => { bodyStarted = resolve; });
  pages['https://acme.com/slow'] = ({ signal }) => page(new ReadableStream({
    start(c) { signal.addEventListener('abort', () => c.error(signal.reason)); },
    pull() { bodyStarted(); },
  }));
  const pending = fetchJd('https://acme.com/slow');
  await started;
  mock.timers.tick(10000);
  assert.match((await pending).body.message, /too long to respond/);
  mock.timers.reset();
});

test('fetch-jd: pages built from unclosed tags are processed quickly', async () => {
  const size = 2 * 1024 * 1024;
  for (const unit of ['<', '<script>', '<header ', '</script ']) {
    pages['https://acme.com/evil'] = () => page(unit.repeat(Math.floor(size / unit.length)));
    const start = performance.now();
    await fetchJd('https://acme.com/evil');
    const ms = performance.now() - start;
    assert.ok(ms < 1500, `${unit} took ${Math.round(ms)}ms`);
  }
});

test('fetch-jd: twenty a day, and refuses without a rate limit', async () => {
  pages['https://acme.com/job'] = () => page(JOB_PAGE);
  for (let i = 0; i < 20; i++) assert.equal((await fetchJd('https://acme.com/job')).status, 200);
  assert.equal((await fetchJd('https://acme.com/job')).status, 429);
  assert.equal(pageCalls().length, 20);

  env.DAILY_LIMIT = undefined;
  assert.equal((await fetchJd('https://acme.com/job')).status, 503);
  assert.equal(pageCalls().length, 20);
});

// --- /api/signup ---

test('signup: stores the email without the IP address', async () => {
  assert.equal((await signup('Ada@Example.com')).status, 200);
  const record = JSON.parse(env.RATE_LIMIT.data.get('signup:ada@example.com'));
  assert.deepEqual(Object.keys(record), ['email', 'timestamp']);
  for (const [key, value] of env.RATE_LIMIT.data) {
    assert.ok(!`${key}${value}`.includes('198.51.100.7'), key);
  }
});

test('signup: a repeat does not overwrite the first record', async () => {
  await signup('ada@example.com');
  const first = env.RATE_LIMIT.data.get('signup:ada@example.com');
  assert.match((await signup('ada@example.com')).body.message, /already/);
  assert.equal(env.RATE_LIMIT.data.get('signup:ada@example.com'), first);
});

test('signup: five a day, and refuses without a rate limit', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await signup(`a${i}@example.com`)).status, 200);
  assert.equal((await signup('a5@example.com')).status, 429);
  assert.equal(env.RATE_LIMIT.data.has('signup:a5@example.com'), false);
  assert.equal((await signup('bad address')).status, 400);

  env.DAILY_LIMIT = undefined;
  assert.equal((await signup('b@example.com')).status, 503);
  assert.equal(env.RATE_LIMIT.data.has('signup:b@example.com'), false);
});

// --- Other websites ---

test('requests from other websites are refused before anything is counted or called', async () => {
  const bodies = { '/api/roast': { cv_text: CV }, '/api/fetch-jd': { url: 'https://acme.com/job' }, '/api/signup': { email: 'a@example.com' } };
  for (const [path, body] of Object.entries(bodies)) {
    for (const Origin of ['https://evil.example', 'https://cvroast.dev.evil.example', 'http://cvroast.dev', 'null']) {
      // text/plain is what a page can send elsewhere without asking first
      const res = await post(path, body, undefined, { Origin, 'Content-Type': 'text/plain' });
      assert.equal(res.status, 403, `${path} from ${Origin}`);
      assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
    }
    const preflight = await worker.fetch(new Request(`https://cvroast.dev${path}`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
    }), env, {});
    assert.equal(preflight.status, 405, path);
    assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), null);
  }
  assert.deepEqual(calls, []);
  assert.equal(env.DAILY_LIMIT.objects.size, 0);
  assert.equal(env.RATE_LIMIT.data.size, 0);
});

test('requests from the site itself are served without CORS headers', async () => {
  pages['https://acme.com/job'] = () => page(JOB_PAGE);
  const Origin = 'https://cvroast.dev';
  for (const [path, body] of [
    ['/api/roast', { cv_text: CV }], ['/api/fetch-jd', { url: 'https://acme.com/job' }], ['/api/signup', { email: 'a@example.com' }],
  ]) {
    const res = await post(path, body, undefined, { Origin });
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
  }
});

// --- Pages ---

for (const file of ['public/index.html', 'index.html']) {
  test(`${file}: CDN files are pinned and hashed, and model output is sanitized`, () => {
    const html = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const scripts = html.match(/<script src=[^>]*>/g);
    assert.equal(scripts.length, 3);
    for (const tag of scripts) {
      assert.match(tag, /@\d+\.\d+\.\d+\//);
      assert.match(tag, / integrity="sha384-[\w+/]{64}" crossorigin="anonymous"/);
    }
    assert.doesNotMatch(html, /import\('http/);
    assert.equal(html.match(/marked\.parse\(/g).length, 1);
    assert.match(html, /DOMPurify\.sanitize\(marked\.parse\(markdown\), ROAST_HTML\)/);
  });
}
