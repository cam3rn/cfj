#!/usr/bin/env node
'use strict';
// Tests for the caching planner. No dependencies: `npm test`.
// Requests are fake and the upstream is a local mock, so nothing here costs money.

const assert = require('assert');
const http = require('http');
const { execFileSync } = require('child_process');
const path = require('path');

const upstreamBodies = [];
let upstreamCacheRead = 0;
const mock = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    upstreamBodies.push(JSON.parse(raw));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 10, cache_read_input_tokens: upstreamCacheRead, cache_creation_input_tokens: upstreamCacheRead ? 0 : 500, output_tokens: 5 },
    }));
  });
});

// ---- fake JanitorAI requests ------------------------------------------------
const STABLE = Array.from({ length: 120 }, (_, i) => `Bot definition line ${i}: Katsuki is loud, proud and secretly loyal.`).join('\n') + '\nHe calls Izuku "Deku" and Izuku calls him "Kacchan".\n';
const SCENARIO = 'Scenario: second year at UA, the dorms, late evening.\n';
const insert = (n) => (n ? 'MHA has strong continuity and remembers important emotional developments in the story. '.repeat(Math.ceil(n / 87)).slice(0, n) + '\n' : '');
const WINDOW = 30; // messages the fake frontend keeps
const SENT_FULL = WINDOW + 1; // the trimmed chat starts with a bot reply, so the translator puts a placeholder user message first

// The chat is: bot greeting, user 1, bot 1, user 2, ...  Turn k ends with user k.
function chatUpTo(k, userText) {
  const chat = [{ role: 'assistant', content: 'Greeting: Oi. What do you want, nerd?' }];
  for (let i = 1; i <= k; i++) {
    chat.push({ role: 'user', content: userText ? userText : `User message ${i}: tell me more about day ${i}.` });
    if (i < k) chat.push({ role: 'assistant', content: `Bot reply ${i}: ${'He scoffs and keeps talking. '.repeat(6)}(${i})` });
  }
  return chat;
}

function request(k, system, { window = WINDOW, userText } = {}) {
  return {
    model: 'claude-opus-5-5', max_tokens: 500, temperature: 0.8, stream: false,
    messages: [{ role: 'system', content: system }, ...chatUpTo(k, userText).slice(-window)],
  };
}

const marksIn = (body) => {
  const out = [];
  (body.system || []).forEach((b, i) => { if (b.cache_control) out.push(`system[${i}]`); });
  (body.messages || []).forEach((m, i) => m.content.forEach((b) => { if (b.cache_control) out.push(`msg[${i}]`); }));
  return out;
};
const strip = (messages) => JSON.stringify(messages, (key, value) => (key === 'cache_control' ? undefined : value));
const systemText = (body) => body.system.map((b) => b.text).join('');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

function load() {
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${mock.address().port}`;
  process.env.LOG_REQUESTS = 'false';
  process.env.DEBUG_PREFIX = 'false';
  delete process.env.CACHE;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.PROXY_KEY;
  return require('../server.js');
}

let proxy;
function plan(key, oa) {
  const body = proxy.openaiToAnthropic(oa);
  const info = proxy.applyCaching(body, key, 'test');
  return { body, info };
}

test('system text that changes mid-way: request 2 marks only the stable system prefix', () => {
  const sys = (n) => STABLE + insert(n) + SCENARIO;
  const r1 = plan('changing', request(40, sys(6800)));
  const r2 = plan('changing', request(41, sys(0)));
  const r3 = plan('changing', request(42, sys(5200)));

  assert.deepStrictEqual(marksIn(r1.body), [], 'first request after a restart has no breakpoints');

  assert.deepStrictEqual(marksIn(r2.body), ['system[0]'], 'request 2 has exactly one breakpoint, on the first system block');
  assert.strictEqual(r2.body.system.length, 2, 'system is sent as two blocks');
  assert.strictEqual(r2.body.system[0].text, STABLE, 'the marked block is exactly the stable text');
  assert.strictEqual(systemText(r2.body), sys(0), 'no system text is lost or changed by the split');
  assert.strictEqual(r2.info.dropped, 0);
  assert.strictEqual(r2.body.messages.length, SENT_FULL, 'the history is sent in full while the system text keeps changing');

  assert.deepStrictEqual(marksIn(r3.body), ['system[0]']);
  assert.deepStrictEqual(r3.body.system[0], r2.body.system[0], 'request 3 sends the same marked block, so it reads the cache');
  assert.strictEqual(systemText(r3.body), sys(5200));
  assert.strictEqual(r3.body.messages.length, SENT_FULL);
});

test('unchanged system, trimmed history: the anchored history of request 2 reappears byte-identical in request 3', () => {
  const sys = STABLE + SCENARIO;
  const r1 = plan('anchored', request(40, sys));
  const r2 = plan('anchored', request(41, sys));
  const r3 = plan('anchored', request(42, sys));

  assert.deepStrictEqual(marksIn(r1.body), []);
  assert.strictEqual(r1.body.messages.length, SENT_FULL);

  assert.ok(r2.info.reanchored && r2.info.dropped > 0, 'request 2 anchors the history');
  assert.ok(Math.abs(r2.info.dropped - WINDOW * 0.33) <= 2, `drops about a third (dropped ${r2.info.dropped} of ${WINDOW})`);
  assert.strictEqual(r2.body.messages[0].role, 'user', 'first message sent is a user message');
  assert.deepStrictEqual(marksIn(r2.body).slice(0, 1), ['system[0]']);
  assert.strictEqual(r2.body.system.length, 1, 'an unchanged system text stays one block');
  assert.ok(marksIn(r2.body).includes(`msg[${r2.body.messages.length - 1}]`), 'the end of the history is marked');
  assert.ok(marksIn(r2.body).length <= 4);

  assert.strictEqual(r3.info.reanchored, false);
  assert.strictEqual(r3.body.messages.length, r2.body.messages.length + 2, 'request 3 = request 2 + the reply + the new message');
  assert.strictEqual(strip(r3.body.messages.slice(0, r2.body.messages.length)), strip(r2.body.messages), 'history is byte-identical');
  assert.strictEqual(strip(r3.body.system), strip(r2.body.system), 'system is byte-identical');
  assert.deepStrictEqual(marksIn(r3.body), ['system[0]', `msg[${r3.body.messages.length - 1}]`]);
});

test('the anchor holds until it is trimmed away, then moves once', () => {
  const sys = STABLE + SCENARIO;
  let prev = null;
  let moves = 0;
  for (let k = 40; k <= 75; k++) {
    const r = plan('long', request(k, sys));
    assert.strictEqual(r.body.messages[0].role, 'user');
    assert.ok(marksIn(r.body).length <= 4);
    if (prev && !r.info.reanchored) {
      assert.strictEqual(strip(r.body.messages.slice(0, prev.body.messages.length)), strip(prev.body.messages), `turn ${k} only adds to the end`);
    }
    if (r.info.reanchored) {
      moves++;
      assert.ok(Math.abs(r.info.dropped - WINDOW * 0.33) <= 2);
      assert.ok(marksIn(r.body).includes('system[0]'), 'the system prefix is still marked on a re-anchor turn');
    }
    if (k > 40) assert.ok(r.body.messages.length >= WINDOW * 0.6, 'never drops more than about a third');
    prev = r;
  }
  assert.ok(moves >= 3 && moves <= 8, `re-anchors every few turns, not every turn (${moves} moves in 35 turns)`);
});

test('a short chat that is not trimmed loses no history', () => {
  const sys = STABLE + SCENARIO;
  let prev = null;
  for (let k = 1; k <= 8; k++) {
    const r = plan('short', request(k, sys, { window: 1000 }));
    assert.strictEqual(r.info.dropped || 0, 0);
    assert.strictEqual(r.body.messages.length, 2 * k + 1, 'placeholder + greeting + every message so far');
    if (k === 1) assert.deepStrictEqual(marksIn(r.body), []);
    else assert.ok(marksIn(r.body).includes(`msg[${r.body.messages.length - 1}]`));
    if (prev) assert.strictEqual(strip(r.body.messages.slice(0, prev.body.messages.length)), strip(prev.body.messages));
    prev = r;
  }
});

test('repeated identical user messages do not hijack the anchor', () => {
  const sys = STABLE + SCENARIO;
  for (let k = 40; k <= 70; k++) {
    const r = plan('dupes', request(k, sys, { userText: 'continue' }));
    assert.ok(r.body.messages.length >= WINDOW * 0.6, `turn ${k} kept ${r.body.messages.length} of ${WINDOW} messages`);
  }
});

test('switching to another bot starts over without breakpoints', () => {
  const other = 'A completely different bot. '.repeat(400);
  plan('switch', request(5, STABLE + SCENARIO, { window: 1000 }));
  plan('switch', request(6, STABLE + SCENARIO, { window: 1000 }));
  const r = plan('switch', request(3, other, { window: 1000 }));
  assert.deepStrictEqual(marksIn(r.body), []);
  assert.strictEqual(r.info.dropped, 0);
});

test('guard: three marked requests without a cache read turn breakpoints off, a matching prefix turns them back on', async () => {
  const { port } = proxy.server.address();
  const logs = [];
  const realLog = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  const send = async (k) => {
    upstreamBodies.length = 0;
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-ant-guard-test' },
      body: JSON.stringify(request(k, STABLE + SCENARIO, { window: 1000 })),
    });
    assert.strictEqual(res.status, 200);
    await res.json();
    assert.strictEqual(upstreamBodies.length, 1);
    return marksIn(upstreamBodies[0]).length;
  };
  try {
    upstreamCacheRead = 0;
    assert.strictEqual(await send(1), 0, 'request 1: no breakpoints');
    assert.ok(await send(2) > 0, 'request 2: marked, miss 1');
    assert.ok(await send(3) > 0, 'request 3: marked, miss 2');
    assert.ok(await send(4) > 0, 'request 4: marked, miss 3');
    assert.ok(logs.some((l) => l.startsWith('[cache guard] off after 3 misses')), 'logs "[cache guard] off after 3 misses"');
    assert.strictEqual(await send(5), 0, 'request 5: guard is off, no breakpoints');
    upstreamCacheRead = 4000;
    assert.ok(await send(6) > 0, 'request 6: prefix matches the previous request, breakpoints are back');
    assert.ok(logs.some((l) => l.startsWith('[cache guard] back on')));
    assert.ok(await send(7) > 0);
    assert.ok(!logs.some((l) => /sk-ant-guard-test/.test(l)), 'the key never appears in the logs');
  } finally {
    console.log = realLog;
  }
});

test('CACHE=off adds no breakpoints and drops no history', () => {
  const script = `
    const p = require(${JSON.stringify(path.join(__dirname, '..', 'server.js'))});
    const sys = 'x'.repeat(50) + '\\n' + 'Stable line.\\n'.repeat(400);
    for (let k = 40; k <= 43; k++) {
      const msgs = [{ role: 'system', content: sys }];
      for (let i = k - 15; i <= k; i++) { msgs.push({ role: 'user', content: 'u' + i }); if (i < k) msgs.push({ role: 'assistant', content: 'a' + i }); }
      const body = p.openaiToAnthropic({ model: 'claude-opus-5-5', messages: msgs });
      const before = body.messages.length;
      p.applyCaching(body, 'k', 't');
      if (JSON.stringify(body).includes('cache_control')) throw new Error('breakpoint added with CACHE=off');
      if (body.messages.length !== before) throw new Error('history dropped with CACHE=off');
    }
    console.log('ok');`;
  const out = execFileSync(process.execPath, ['-e', script], { env: { ...process.env, CACHE: 'off', DEBUG_PREFIX: 'false' } }).toString();
  assert.strictEqual(out.trim(), 'ok');
});

(async () => {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  proxy = load();
  await new Promise((r) => proxy.server.listen(0, '127.0.0.1', r));
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${name}\n     ${String(e && e.message).replace(/\n/g, '\n     ')}`);
    }
  }
  proxy.server.close();
  mock.close();
  if (typeof proxy.server.closeAllConnections === 'function') proxy.server.closeAllConnections();
  console.log(`\n${tests.length - failed} of ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
