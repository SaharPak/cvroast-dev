/**
 * Checks the model request, how its answer is read, and the cost shown on the page.
 * The model is a stub: nothing here reaches the internet or the paid API.
 *
 * Run with: node --test test/*.test.mjs   (Node 22.15 or newer)
 */

import { beforeEach, afterEach, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

// Pull request 12 counts limits in a Durable Object. The stand-ins for it here and in
// `env` let this file pass whichever pull request is merged first.
registerHooks({
  resolve: (name, context, next) =>
    name === 'cloudflare:workers'
      ? { url: 'data:text/javascript,export class DurableObject {}', shortCircuit: true }
      : next(name, context),
});
const { handleRoast } = await import('../functions/api/roast.js');

const ROAST = '## Score: 3.4/5\n\n**Role:** Data Engineer';
const THINKING = { type: 'thinking', thinking: '', signature: 'c2lnbmF0dXJl' };
const text = value => ({ type: 'text', text: value });

let env, sent, answer;

beforeEach(() => {
  const kv = new Map();
  env = {
    ANTHROPIC_API_KEY: 'test-key',
    RATE_LIMIT: { get: async key => kv.get(key) ?? null, put: async (key, value) => { kv.set(key, value); } },
    DAILY_LIMIT: { getByName: () => ({ take: async () => true }) },
  };
  sent = [];
  answer = { content: [THINKING, text(ROAST)], stop_reason: 'end_turn', usage: { input_tokens: 6000, output_tokens: 3000 } };

  mock.method(console, 'error', () => {});
  mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), 'https://api.anthropic.com/v1/messages');
    sent.push(JSON.parse(init.body));
    return Response.json(answer);
  });
});

afterEach(() => mock.restoreAll());

async function roast() {
  const res = await handleRoast(new Request('https://cvroast.dev/api/roast', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.7' },
    body: JSON.stringify({ cv_text: 'Built and shipped things. '.repeat(20) }),
  }), env);
  return { status: res.status, body: await res.json() };
}

test('the request uses a current model and only settings it accepts', async () => {
  await roast();
  const [{ system, messages, ...settings }] = sent;
  // Sonnet 5.6 returns a 400 for sampling settings, a thinking budget or a prefilled answer
  assert.deepEqual(settings, {
    model: 'claude-sonnet-5-6',
    max_tokens: 20000,
    output_config: { effort: 'low' },
  });
  assert.match(system, /## Output Format \(REQUIRED/);
  assert.deepEqual(messages.map(m => m.role), ['user']);
});

test('the roast is found after a thinking block', async () => {
  const { status, body } = await roast();
  assert.equal(status, 200);
  assert.equal(body.markdown, ROAST);
  assert.deepEqual(body.tokens, { input: 6000, output: 3000, total: 9000 });
});

test('the roast is found without a thinking block, and split text is joined', async () => {
  answer.content = [text('## Score: 3.4/5\n\n'), text('**Role:** Data Engineer')];
  assert.equal((await roast()).body.markdown, ROAST);
});

test('an answer that is only thinking is an error, not an empty roast', async () => {
  answer = { ...answer, content: [THINKING], stop_reason: 'max_tokens' };
  const { status, body } = await roast();
  assert.equal(status, 502);
  assert.equal(body.error, 'empty_response');
});

test('a refusal is an error, even with part of a roast in it', async () => {
  for (const content of [[], [text('## Score: 3')], [THINKING, text('## Score: 3')]]) {
    answer = { ...answer, content, stop_reason: 'refusal' };
    const { status, body } = await roast();
    assert.equal(status, 502);
    assert.equal(body.markdown, undefined);
  }
});

for (const file of ['public/index.html', 'index.html']) {
  test(`${file}: the cost estimate uses $2 in and $10 out per million tokens`, () => {
    const html = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const formula = html.match(/const cost = (.+);/)[1];
    const cost = new Function('tokens', `return ${formula}`);
    assert.equal(cost({ input: 1_000_000, output: 0 }), 2);
    assert.equal(cost({ input: 0, output: 1_000_000 }), 10);
  });
}
