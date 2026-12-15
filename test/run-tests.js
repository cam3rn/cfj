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
    const usage = { input_tokens: 10, cache_read_input_tokens: upstreamCacheRead, cache_creation_input_tokens: upstreamCacheRead ? 0 : 500, output_tokens: 5 };
    if (upstreamBodies[upstreamBodies.length - 1].stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const ev = (o) => res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
      ev({ type: 'message_start', message: { id: 'msg_test', model: 'claude-opus-5-5', usage } });
      ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'o' } });
      ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'k' } });
      ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } });
      return res.end();
    }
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
const END = { type: 'text', text: require('../server.js').SYSTEM_END };

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// A fresh copy of the proxy, configured by environment variables.
function load(placement, loreCache) {
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${mock.address().port}`;
  process.env.LOG_REQUESTS = 'false';
  process.env.DEBUG_PREFIX = 'false';
  delete process.env.CACHE;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.PROXY_KEY;
  if (placement) process.env.VOLATILE_PLACEMENT = placement; else delete process.env.VOLATILE_PLACEMENT;
  if (loreCache) process.env.LORE_CACHE = loreCache; else delete process.env.LORE_CACHE;
  delete require.cache[require.resolve('../server.js')];
  return require('../server.js');
}

let proxy;       // default settings (changing system text is moved to the end)
let proxySystem; // VOLATILE_PLACEMENT=system
let proxyNoLore; // LORE_CACHE=off
function planWith(p, key, oa) {
  const body = p.openaiToAnthropic(oa);
  const info = p.applyCaching(body, key, 'test');
  return { body, info };
}
const plan = (key, oa) => planWith(proxy, key, oa);
const textOf = (message) => message.content.map((b) => b.text).join('');

test('VOLATILE_PLACEMENT=system, system text that changes mid-way: request 2 marks only the stable system prefix', () => {
  const sys = (n) => STABLE + insert(n) + SCENARIO;
  const r1 = planWith(proxySystem, 'changing', request(40, sys(6800)));
  const r2 = planWith(proxySystem, 'changing', request(41, sys(0)));
  const r3 = planWith(proxySystem, 'changing', request(42, sys(5200)));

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

test('changing system text is moved to the end: identical system block and identical history up to the final user message', () => {
  const sys = (n) => STABLE + insert(n) + SCENARIO;
  // A bigger lorebook leaves the frontend less room for history, so the window changes too.
  const r1 = plan('end', request(40, sys(6800), { window: 16 }));
  const r2 = plan('end', request(41, sys(0), { window: 30 }));
  const r3 = plan('end', request(42, sys(5200), { window: 12 }));

  assert.deepStrictEqual(marksIn(r1.body), [], 'first request after a restart has no breakpoints');
  assert.strictEqual(systemText(r1.body), sys(6800), 'and is sent as it came');

  for (const [r, n] of [[r2, 0], [r3, 5200]]) {
    assert.strictEqual(r.body.system.length, 2, 'the system prompt is only the stable prefix and the closing block');
    assert.strictEqual(r.body.system[0].text, STABLE);
    assert.deepStrictEqual(r.body.system[1], END, 'the closing block is always the same and is not marked');
    assert.ok(r.body.system[0].cache_control, 'and it is marked');
    const last = r.body.messages[r.body.messages.length - 1];
    assert.strictEqual(last.role, 'user');
    assert.ok(last.content[0].text.includes((insert(n) + SCENARIO).trim()), 'the rest of the system text is in the final user message');
    assert.strictEqual(STABLE + insert(n) + SCENARIO, r.body.system[0].text + insert(n) + SCENARIO, 'no system text is lost');
    assert.ok(textOf(last).endsWith(`User message ${n ? 42 : 41}: tell me more about day ${n ? 42 : 41}.`), 'the user\'s own message comes last');
    assert.ok(!last.content.some((b) => b.cache_control), 'the message carrying the changing text is not marked');
    assert.ok(marksIn(r.body).length <= 4);
  }
  assert.deepStrictEqual(r3.body.system, r2.body.system, 'identical system block although the lorebook text differs');

  const shared = r2.body.messages.length - 1; // everything before request 2's final user message
  assert.strictEqual(strip(r3.body.messages.slice(0, shared)), strip(r2.body.messages.slice(0, shared)), 'identical history up to the final user message');
  assert.strictEqual(textOf(r3.body.messages[shared]), 'User message 41: tell me more about day 41.', 'that message is then sent as the user wrote it');
  assert.strictEqual(r3.body.messages.length, r2.body.messages.length + 2);
  assert.ok(r3.body.messages.length > 12 + 1, 'the history does not shrink when the frontend sends less of it');
  assert.ok(marksIn(r2.body).includes(`msg[${r2.body.messages.length - 2}]`), 'request 2 marks the last message before the final user message');
  assert.ok(marksIn(r3.body).includes(`msg[${r3.body.messages.length - 2}]`));
});

test('changing system text and a history window that jumps around: the history sent only grows at the end', () => {
  const lore = [6800, 0, 5200, 3000, 6100, 1200, 4500];
  const windows = [16, 30, 20, 24, 16, 28, 22];
  let prev = null;
  let moves = 0;
  for (let k = 40; k <= 75; k++) {
    const i = (k - 40) % lore.length;
    const r = plan('jumpy', request(k, STABLE + insert(lore[i]) + SCENARIO, { window: windows[i] }));
    assert.ok(marksIn(r.body).length <= 4);
    assert.strictEqual(r.body.messages[0].role, 'user');
    if (k > 40) assert.deepStrictEqual(r.body.system, [{ type: 'text', text: STABLE, cache_control: { type: 'ephemeral' } }, END]);
    if (k > 41) assert.ok(r.body.messages.length >= 18, `turn ${k} sent ${r.body.messages.length} messages`);
    if (r.info.reanchored) moves++;
    else if (k > 41) {
      const shared = prev.body.messages.length - 1;
      assert.strictEqual(strip(r.body.messages.slice(0, shared)), strip(prev.body.messages.slice(0, shared)), `turn ${k} only adds to the end`);
      assert.ok(marksIn(r.body).some((m) => m.startsWith('msg[')), `turn ${k} marks the history`);
    }
    prev = r;
  }
  assert.ok(moves >= 2 && moves <= 8, `re-anchors every few turns, not every turn (${moves} moves in 35 turns)`);
});

// The remembered history must never bring back something the chat no longer contains.
const custom = (chat, system, window) => ({ model: 'claude-opus-5-5', max_tokens: 500, messages: [{ role: 'system', content: system }, ...chat.slice(-window)] });
const allText = (body) => body.messages.map(textOf).join('\n');

test('deleting the last messages and carrying on: the deleted messages are not sent again', () => {
  const sys = (n) => STABLE + insert(n) + SCENARIO;
  for (let k = 40; k <= 44; k++) plan('rewind', request(k, sys(k % 2 ? 0 : 5000), { window: k % 2 ? 30 : 16 }));
  const chat = chatUpTo(44).slice(0, -5); // back to the bot's reply 41
  chat.push({ role: 'user', content: 'Actually, let us go to the beach instead.' });
  const r = plan('rewind', custom(chat, sys(5000), 16));
  const text = allText(r.body);
  for (const gone of ['User message 42:', 'Bot reply 42:', 'User message 43:', 'Bot reply 43:', 'User message 44:']) {
    assert.ok(!text.includes(gone), `"${gone}" was deleted and must not be sent`);
  }
  assert.ok(text.includes('Bot reply 41:') && text.endsWith('Actually, let us go to the beach instead.'));
  assert.ok(r.body.messages.length > 16 + 1, 'older history is still kept');
});

test('editing an earlier message: the edited text is sent, the old text is not', () => {
  const sys = (n) => STABLE + insert(n) + SCENARIO;
  for (let k = 40; k <= 43; k++) plan('edit', request(k, sys(k % 2 ? 0 : 5000), { window: k % 2 ? 30 : 16 }));
  const chat = chatUpTo(44);
  const at = chat.findIndex((m) => m.content.startsWith('User message 40:'));
  chat[at] = { role: 'user', content: 'Edited: I never asked about day 40.' };
  const r = plan('edit', custom(chat, sys(5000), 16));
  const text = allText(r.body);
  assert.ok(text.includes('Edited: I never asked about day 40.'));
  assert.ok(!text.includes('User message 40:'), 'the old version of the edited message must not be sent');
});

test('another chat with the same bot: nothing from the first chat is sent', () => {
  const sys = (n) => STABLE + insert(n) + SCENARIO;
  for (let k = 40; k <= 43; k++) plan('two-chats', request(k, sys(k % 2 ? 0 : 5000), { window: k % 2 ? 30 : 16 }));
  for (const [k, window] of [[3, 1000], [50, 16], [1, 1000]]) {
    const r = plan('two-chats', request(k, sys(3000), { window, userText: 'Second chat: hello again.' }));
    assert.ok(!allText(r.body).includes('User message'), `chat 2 at turn ${k} contains a message from chat 1`);
    assert.strictEqual(r.body.messages.length, Math.min(window, 2 * k) + 1, 'and is sent as it came');
  }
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
  assert.deepStrictEqual(r2.body.system.slice(1), [END], 'an unchanged system text stays one block, followed by the closing block');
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

// ---- lorebook text that repeats ---------------------------------------------
// After the stable definition: a memory block that is rewritten every turn and sits
// in a different place on alternate turns, a scenario, always-on lore, "arc" entries
// that come and go, and closing rules.
const loreLines = (tag, n) => Array.from({ length: n }, (_, i) => `${tag} line ${i}: ${'the hero course trains at ground beta. '.repeat(6)}\n`).join('');
const ALWAYS = loreLines('Always-on lore', 24);
const ARC = (i) => `Arc: **Season ${i}**\n` + loreLines(`Arc ${i}`, 12);
const RULES = '{{user}} is your roleplay partner.\n' + loreLines('Rule', 8);
const memoryBlock = (k) => `[[MEMORY_START]]\nStory so far: what happened up to turn ${k}, told differently each time (${k * 7919}).\n[[MEMORY_END]]\n`;
const loreSystem = (k, arcs, { always = true } = {}) => STABLE + (k % 2 ? memoryBlock(k) : '') + SCENARIO + (always ? ALWAYS : '') + arcs.map(ARC).join('') + RULES + (k % 2 ? '' : memoryBlock(k));
const cachedLore = (body) => body.system.slice(1, -1).map((b) => b.text).join('');
const blockOf = (message, start) => { const b = message.content.find((x) => x.text.startsWith(start)); return b ? b.text : ''; };
const movedText = (body) => blockOf(body.messages[body.messages.length - 1], '[Additional context');
const attachedText = (message) => blockOf(message, '[Context from the bot');

test('lorebook text that repeats is sent as a cached system block, only what changed goes after the history, nothing is lost', () => {
  const r1 = plan('lore', request(40, loreSystem(40, [1, 2])));
  const r2 = plan('lore', request(41, loreSystem(41, [1, 2])));
  const r3 = plan('lore', request(42, loreSystem(42, [1, 2])));

  assert.deepStrictEqual(marksIn(r1.body), [], 'first request after a restart has no breakpoints');

  for (const [r, k] of [[r2, 41], [r3, 42]]) {
    assert.strictEqual(r.body.system[0].text, STABLE, 'the first block is still the stable definition');
    assert.strictEqual(r.body.system.length, 3, 'stable definition, repeating lore, closing block');
    assert.deepStrictEqual(marksIn(r.body).slice(0, 2), ['system[0]', 'system[1]'], 'the repeating lore follows as a marked system block');
    assert.deepStrictEqual(r.body.system[2], END);
    const lore = cachedLore(r.body);
    for (const part of [SCENARIO, ALWAYS, ARC(1), ARC(2), RULES]) assert.ok(lore.includes(part), 'the repeating text is in the cached block');
    assert.ok(!lore.includes('Story so far'), 'the memory block, which changes every turn, is not');
    const moved = movedText(r.body);
    assert.ok(moved.includes(memoryBlock(k)), 'this turn\'s memory block is sent in front of the user\'s message, with its opening and closing line');
    assert.ok(!moved.includes('Always-on lore line 3:') && !moved.includes('Arc 1 line 3:'), 'and the cached text is not sent a second time');
    // every line of the changing system text is sent exactly once
    for (const line of loreSystem(k, [1, 2]).slice(STABLE.length).split('\n').filter((l) => l.trim())) {
      const n = (lore.includes(line) ? 1 : 0) + (moved.includes(line) ? 1 : 0);
      assert.strictEqual(n, 1, `line sent ${n} times: ${line.slice(0, 60)}`);
    }
    assert.ok(marksIn(r.body).length <= 4, 'never more than 4 breakpoints');
    assert.ok(textOf(r.body.messages[r.body.messages.length - 1]).endsWith(`User message ${k}: tell me more about day ${k}.`), 'the user\'s own message comes last');
  }
  assert.deepStrictEqual(r3.body.system, r2.body.system, 'identical system blocks on the next turn, so they are read from the cache');
  const shared = r2.body.messages.length - 1;
  assert.strictEqual(strip(r3.body.messages.slice(0, shared)), strip(r2.body.messages.slice(0, shared)), 'and the history behind them is identical too');
});

test('a lore entry the frontend stops sending stays in the cached block for now; when much of the block is gone it is rebuilt without it', () => {
  plan('lore-stale', request(40, loreSystem(40, [1, 2])));
  const r2 = plan('lore-stale', request(41, loreSystem(41, [1, 2])));
  const r3 = plan('lore-stale', request(42, loreSystem(42, [1]))); // arc 2 is no longer triggered
  assert.deepStrictEqual(r3.body.system, r2.body.system, 'the blocks are left as they are, so the history behind them stays cached');
  assert.ok(marksIn(r3.body).some((m) => m.startsWith('msg[')), 'and the history is still marked');
  assert.ok(!movedText(r3.body).includes('Arc 1 line 3:'), 'what is still cached is not sent twice');

  // A new entry starts to be sent: it is paid in full until the blocks are rebuilt.
  const r4 = plan('lore-stale', request(43, loreSystem(43, [1, 3])));
  assert.deepStrictEqual(r4.body.system, r2.body.system);
  assert.ok(movedText(r4.body).includes('Arc 3 line 3:'), 'a newly triggered entry goes after the history');

  // Most of the cached text disappears: rebuild now.
  const r5 = plan('lore-stale', request(44, loreSystem(44, [3], { always: false })));
  const r6 = plan('lore-stale', request(45, loreSystem(45, [3], { always: false })));
  for (const r of [r5, r6]) {
    const sent = cachedLore(r.body) + movedText(r.body);
    assert.ok(!sent.includes('Always-on lore line') && !sent.includes('Arc 1 line') && !sent.includes('Arc 2 line'), 'text the frontend no longer sends is gone');
    assert.ok(sent.includes('Arc 3 line 3:') && sent.includes(SCENARIO.trim()), 'what it does send is all there');
  }
  assert.ok(cachedLore(r6.body).includes('Arc 3 line 3:'), 'and the entry that kept repeating is now cached');
});

test('LORE_CACHE=off: all of the changing system text goes after the history', () => {
  planWith(proxyNoLore, 'nolore', request(40, loreSystem(40, [1])));
  const r2 = planWith(proxyNoLore, 'nolore', request(41, loreSystem(41, [1])));
  assert.deepStrictEqual(r2.body.system.map((b) => b.text), [STABLE, END.text]);
  assert.ok(movedText(r2.body).includes(loreSystem(41, [1]).slice(STABLE.length).trim()), 'the text is moved as it came');
});

test('a lore entry that starts repeating mid-chat is cached with the history: it stays in front of the message it first came with', () => {
  const send = (k, arcs) => plan('lore-att', request(k, loreSystem(k, arcs), { window: 1000 }));
  send(40, [1]);
  const r2 = send(41, [1]);
  const r3 = send(42, [1, 3]); // arc 3 is triggered for the first time
  const r4 = send(43, [1, 3]); // and again: it repeats
  const r5 = send(44, [1, 3]);
  const r6 = send(45, [1]);    // no longer triggered

  assert.ok(movedText(r3.body).includes('Arc 3 line 3:'), 'the first time, the entry is sent at full price in front of the newest message');
  for (const r of [r3, r4, r5, r6]) assert.deepStrictEqual(r.body.system, r2.body.system, 'the system blocks are never touched, so the history behind them stays cached');

  const at = r4.body.messages.length - 1;
  const last = r4.body.messages[at];
  assert.ok(attachedText(last).includes(ARC(3)), 'the second time, it is put in front of the newest message to stay');
  assert.ok(last.content[0].cache_control && marksIn(r4.body).length === 3, 'and marked, so it is written to the cache with the history');
  assert.ok(!movedText(r4.body).includes('Arc 3 line'), 'it is not sent a second time');
  assert.ok(movedText(r4.body).includes(memoryBlock(43)), 'what changes every turn still follows it');
  assert.ok(textOf(last).endsWith('User message 43: tell me more about day 43.'), 'and the user\'s own message comes last');

  for (const [r, k] of [[r5, 44], [r6, 45]]) {
    assert.strictEqual(r.body.messages[at].content.length, 2, 'afterwards that message is the kept lore and the user\'s text');
    assert.strictEqual(attachedText(r.body.messages[at]), attachedText(last), 'the lore is still in front of the message it came with, unchanged');
    assert.strictEqual(strip(r.body.messages.slice(0, at)), strip(r4.body.messages.slice(0, at)), 'and the history before it is byte-identical');
    const newest = r.body.messages[r.body.messages.length - 1];
    assert.ok(!attachedText(newest) && !movedText(r.body).includes('Arc 3 line'), `turn ${k}: nothing of it is sent again`);
    assert.ok(marksIn(r.body).some((m) => m.startsWith('msg[')), 'the history is marked');
  }
});

test('when the history is written to the cache again, lore kept with the history moves into a new system block behind the old one', () => {
  const send = (k, arcs) => plan('lore-fold', request(k, loreSystem(k, arcs)));
  send(40, [1]);
  const r2 = send(41, [1]);
  let attached = false;
  let folded = null;
  for (let k = 42; k < 60 && !folded; k++) {
    const r = send(k, [1, 3]);
    const carrying = r.body.messages.filter((m) => attachedText(m)).length;
    if (carrying) attached = true;
    assert.ok(carrying <= 1);
    if (attached && r.info.reanchored) folded = r;
    else if (attached) assert.deepStrictEqual(r.body.system, r2.body.system, `turn ${k}: no change to the system blocks between re-anchors`);
  }
  assert.ok(attached, 'the new entry was first kept with the history');
  assert.ok(folded, 'then the history dropped its oldest part');
  assert.strictEqual(folded.body.system.length, 4, 'stable definition, first lore block, new lore block, closing block');
  assert.strictEqual(folded.body.system[1].text, r2.body.system[1].text, 'the first lore block is unchanged, so it is still read from the cache');
  assert.ok(folded.body.system[2].text.includes(ARC(3)), 'the entry is now in a system block');
  assert.deepStrictEqual(marksIn(folded.body).slice(0, 2), ['system[0]', 'system[2]'], 'only the last lore block carries a mark');
  assert.ok(!folded.body.messages.some((m) => attachedText(m)), 'and no longer in the history');
  assert.ok(marksIn(folded.body).length <= 4);
});

test('lore blocks are not rebuilt while history marks are paused, even when an entry comes and goes', () => {
  let r;
  let paused = 0;
  let changes = 0;
  let before = null;
  for (let k = 40; k < 58; k++) {
    r = plan('lore-paused', request(k, loreSystem(k, k % 2 ? [1, 2] : [1]), { window: 60 }));
    const marked = marksIn(r.body).some((m) => m.startsWith('msg['));
    if (k >= 48 && !marked) {
      paused++;
      if (before && JSON.stringify(r.body.system) !== JSON.stringify(before)) {
        changes++;
        assert.strictEqual(strip(r.body.system.slice(0, before.length - 1)), strip(before.slice(0, -1)), `turn ${k}: the blocks that were there are unchanged, one was added behind them`);
      }
      before = r.body.system;
    }
    // the upstream only ever reads the system prefix back, never the history
    if (r.info.done) r.info.done({ input_tokens: 2000, cache_read_input_tokens: 300, cache_creation_input_tokens: 6000, output_tokens: 5 });
  }
  assert.ok(paused >= 4, 'history marks were paused');
  assert.ok(changes <= 1, `the entry that comes and goes is added once, then the blocks stay as they are (${changes} changes in ${paused} turns)`);
  assert.ok(cachedLore(r.body).includes('Always-on lore line 3:'));
});

// ---- the frontend's filler message --------------------------------------------
// JanitorAI puts a user message of one full stop in front of a trimmed chat that
// would otherwise start with a bot reply.
function janitorRequest(k, system, window) {
  const chat = chatUpTo(k).slice(-window);
  if (chat[0].role === 'assistant') chat.unshift({ role: 'user', content: '.' });
  return { model: 'claude-opus-5-5', max_tokens: 500, messages: [{ role: 'system', content: system }, ...chat] };
}

test('the frontend\'s filler message in front of a trimmed chat: the remembered history still lines up and is only added to', () => {
  const sys = (n) => STABLE + insert(n) + SCENARIO;
  const windows = [30, 29, 24, 27, 30, 23, 28, 25]; // even: starts with a bot reply (filler in front), odd: with a user message
  let prev = null;
  let moves = 0;
  for (let k = 40; k < 70; k++) {
    const r = plan('filler', janitorRequest(k, sys(k % 3 ? 4000 + k : 0), windows[(k - 40) % windows.length]));
    if (k > 40) {
      assert.ok(!r.body.messages.some((m) => textOf(m) === '.'), `turn ${k}: the filler is not sent`);
      assert.strictEqual(r.body.messages[0].role, 'user');
      assert.ok(r.body.messages.length >= 16, `turn ${k} sent ${r.body.messages.length} messages`);
    }
    if (r.info.reanchored) moves++;
    else if (k > 41) {
      const shared = prev.body.messages.length - 1;
      assert.strictEqual(strip(r.body.messages.slice(0, shared)), strip(prev.body.messages.slice(0, shared)), `turn ${k} only adds to the end`);
      assert.ok(marksIn(r.body).some((m) => m.startsWith('msg[')), `turn ${k} marks the history`);
    }
    prev = r;
  }
  assert.ok(moves >= 2 && moves <= 8, `re-anchors every few turns, not every turn (${moves} moves in 30 turns)`);
});

// ---- going back in the chat ---------------------------------------------------
test('going back two messages and carrying on: the history before the change is sent unchanged and still marked', () => {
  const sys = (n) => STABLE + insert(n) + SCENARIO;
  plan('rewind', request(40, sys(3000)));
  plan('rewind', request(41, sys(0)));
  const r3 = plan('rewind', request(42, sys(3000)));
  // The user deletes their last message and the reply before it, then writes a new one.
  const chat = chatUpTo(41).slice(0, -2);
  chat.push({ role: 'user', content: 'A different message 41.' });
  const r4 = plan('rewind', { model: 'claude-opus-5-5', max_tokens: 500, messages: [{ role: 'system', content: sys(0) }, ...chat.slice(-WINDOW)] });
  const sent = r4.body.messages;
  assert.strictEqual(textOf(sent[sent.length - 1]).endsWith('A different message 41.'), true);
  assert.ok(!JSON.stringify(sent).includes('User message 42') && !JSON.stringify(sent).includes('Bot reply 41'), 'the deleted messages are not sent');
  const same = sent.length - 1;
  assert.strictEqual(strip(sent.slice(0, same)), strip(r3.body.messages.slice(0, same)), 'everything before the change is byte-identical to what was sent before');
  assert.ok(marksIn(r4.body).some((m) => m.startsWith('msg[')), 'and the history is marked, so that part is read from the cache');
});

test('when the frontend sends far more history than is remembered, the proxy takes it back', () => {
  const sys = (n) => STABLE + insert(n) + SCENARIO;
  plan('more', request(40, sys(6000), { window: 12 }));
  plan('more', request(41, sys(5000), { window: 12 }));
  const r3 = plan('more', request(42, sys(6000), { window: 12 }));
  const r4 = plan('more', request(43, sys(0), { window: 40 })); // the lorebook shrank, the frontend sends 40 messages
  assert.ok(r3.body.messages.length <= 16);
  assert.ok(r4.body.messages.length >= 26, `sent ${r4.body.messages.length} of 40 messages`);
  const r5 = plan('more', request(44, sys(6000), { window: 12 }));
  assert.strictEqual(r5.body.messages.length, r4.body.messages.length + 2, 'and keeps it when the frontend sends less again');
});

test('guard: history marks stop when the history is written to the cache but hardly ever read back', () => {
  const sys = (n) => STABLE + insert(n) + SCENARIO;
  let r;
  let stoppedAt = 0;
  for (let k = 40; k < 52; k++) {
    r = plan('unread', request(k, sys(k % 2 ? 3000 : 0), { window: 60 }));
    const marked = marksIn(r.body).some((m) => m.startsWith('msg['));
    if (k >= 48 && !marked && !stoppedAt) stoppedAt = k;
    // the upstream only ever reads the system prefix back, never the history
    if (r.info.done) r.info.done({ input_tokens: 2000, cache_read_input_tokens: 300, cache_creation_input_tokens: 6000, output_tokens: 5 });
  }
  assert.ok(stoppedAt, 'the history is no longer marked after six marked requests without a history read');
  assert.ok(marksIn(r.body).includes('system[0]'), 'the system prefix is still marked');
  assert.strictEqual(r.body.messages.length, request(51, sys(0), { window: 60 }).messages.length - 1 + 1, 'and no history is lost');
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

// ---- in-chat commands -------------------------------------------------------
const NOTE = (text) => proxy.PROXY_OPEN + text + proxy.PROXY_CLOSE;
const DICE = /(?:\d+)?d\d+(?:[+-]\d+)? roll: \d+(?: \+ \d+)*(?: [+-] \d+)?(?: = -?\d+)?/;

// A chat written out message by message, the way JanitorAI keeps it.
function chatRequest(chat, { stream = false } = {}) {
  return { model: 'claude-opus-5-5', max_tokens: 500, stream, messages: [{ role: 'system', content: STABLE + SCENARIO }, ...chat] };
}
async function post(key, oa) {
  const { port } = proxy.server.address();
  upstreamBodies.length = 0;
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer sk-ant-${key}` },
    body: JSON.stringify(oa),
  });
  assert.strictEqual(res.status, 200);
  if (oa.stream) {
    const raw = await res.text();
    const chunks = raw.split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
    return { text: chunks.map((c) => (c.choices && c.choices[0].delta.content) || '').join(''), chunks, sent: upstreamBodies.slice() };
  }
  const json = await res.json();
  return { text: json.choices[0].message.content, sent: upstreamBodies.slice() };
}
const longChat = (n) => {
  const chat = [{ role: 'assistant', content: 'Greeting: Oi. What do you want, nerd?' }];
  for (let i = 1; i <= n; i++) {
    chat.push({ role: 'user', content: `User message ${i}: tell me more about day ${i}.` });
    chat.push({ role: 'assistant', content: `Bot reply ${i}: ${'He scoffs and keeps talking. '.repeat(6)}(${i})` });
  }
  return chat;
};

test('commands: a message without commands or proxy notes is passed on untouched', () => {
  const oa = chatRequest([...longChat(3), { role: 'user', content: 'See https://example.com//help and a // comment, 2d6 too.' }]);
  const before = JSON.stringify(oa);
  const messages = oa.messages;
  const r = proxy.applyCommands(oa, 'untouched', 'test');
  assert.strictEqual(JSON.stringify(oa), before);
  assert.strictEqual(oa.messages, messages, 'the list itself is not replaced');
  assert.deepStrictEqual(r, { reply: null, prefix: '', charRoll: false });
});

test('commands: several commands in one message are all read, also one straight after another', () => {
  const oa = chatRequest([...longChat(1), { role: 'user', content: '//dice_help //dice_char\n//roll 2d6p3 I jump. //DICE_CHAR this' }]);
  const r = proxy.applyCommands(oa, 'several', 'test');
  const text = oa.messages[oa.messages.length - 1].content;
  assert.ok(/^I jump\.\n\n\[Dice rolled by the system for this message, not chosen by the user: 2d6\+3 roll: \d \+ \d \+ 3 = \d+\.\]$/.test(text), text);
  assert.ok(r.prefix.includes('//help : this list') && r.prefix.includes('Use //dice_char on, //dice_char off or //dice_char this.') && r.prefix.includes('🎲 2d6+3 roll: '), r.prefix);
  assert.strictEqual(r.reply, null);
  assert.strictEqual(r.charRoll, true);
});

test('commands: //help and //status alone are answered by the proxy, nothing is sent to Anthropic, and the exchange is left out afterwards', async () => {
  const chat = longChat(4);
  const before = await post('cmd-help', chatRequest([...chat, { role: 'user', content: 'Go on.' }]));
  assert.strictEqual(before.sent.length, 1);

  const help = await post('cmd-help', chatRequest([...chat, { role: 'user', content: '//help' }]));
  assert.strictEqual(help.sent.length, 0, 'no request to Anthropic for //help');
  assert.ok(help.text.startsWith(proxy.PROXY_OPEN) && help.text.endsWith(proxy.PROXY_CLOSE), 'the answer is a proxy note');
  assert.ok(help.text.includes('//dice_roll') && help.text.includes('//dice_char'));

  const status = await post('cmd-help', chatRequest([...chat, { role: 'user', content: ' //aboutme ' }], { stream: true }));
  assert.strictEqual(status.sent.length, 0, 'no request to Anthropic for //status');
  assert.ok(status.text.includes('Claude caching proxy v') && status.text.includes('Character dice (//dice_char): off'), status.text);

  // The chat goes on: JanitorAI now sends the command and the proxy's answer as history.
  const after = await post('cmd-help', chatRequest([...chat, { role: 'user', content: '//help' }, { role: 'assistant', content: help.text }, { role: 'user', content: 'Go on.' }]));
  assert.strictEqual(after.sent.length, 1);
  assert.strictEqual(strip(after.sent[0].messages), strip(before.sent[0].messages), 'the same messages as without the //help exchange');
  assert.ok(!JSON.stringify(after.sent[0]).includes('proxy>'), 'no proxy note reaches the model');
});

test('commands: //dice_roll is rolled by the proxy, shown in front of the reply, and reads the same when it comes back as history', async () => {
  const chat = longChat(6);
  await post('cmd-dice', chatRequest([...chat.slice(0, -2), { role: 'user', content: 'Warm-up.' }]));
  await post('cmd-dice', chatRequest([...chat, { role: 'user', content: 'Warm-up two.' }]));

  const ask = { role: 'user', content: 'I swing at him. //dice_roll 2d6+3 Then I duck. //roll d20' };
  const r1 = await post('cmd-dice', chatRequest([...chat, ask]));
  assert.strictEqual(r1.sent.length, 1);
  const sentUser = r1.sent[0].messages[r1.sent[0].messages.length - 1];
  const userText = textOf(sentUser);
  assert.ok(userText.startsWith('I swing at him. Then I duck.\n\n[Dice rolled by the system'), userText);
  assert.ok(!userText.includes('//'), 'the commands are gone');
  const rolled = userText.match(new RegExp(DICE.source, 'g'));
  assert.strictEqual(rolled.length, 2);
  const m = /^2d6\+3 roll: (\d) \+ (\d) \+ 3 = (\d+)$/.exec(rolled[0]);
  assert.ok(m && Number(m[1]) + Number(m[2]) + 3 === Number(m[3]) && m[1] >= 1 && m[1] <= 6, rolled[0]);
  assert.ok(/^d20 roll: ([1-9]|1\d|20)$/.test(rolled[1]), rolled[1]);
  assert.strictEqual(r1.text, NOTE(`🎲 ${rolled[0]}\n🎲 ${rolled[1]}`) + '\n\nok', 'the user sees both results in front of the reply');

  // Next turn: the raw message with its commands and the reply with the note come back.
  const next = [...chat, ask, { role: 'assistant', content: r1.text }, { role: 'user', content: 'And then?' }];
  const r2 = await post('cmd-dice', chatRequest(next));
  const sent2 = r2.sent[0].messages;
  assert.strictEqual(strip(sent2.slice(0, r1.sent[0].messages.length)), strip(r1.sent[0].messages), 'everything sent last turn is sent again unchanged');
  assert.strictEqual(textOf(sent2[sent2.length - 2]), 'ok', 'the note is taken out of the reply');
  assert.ok(!r2.text.includes('proxy>'), 'no note on a reply without commands');

  // And the turn after that the history is still only added to (so it can be read from the cache).
  const r3 = await post('cmd-dice', chatRequest([...next, { role: 'assistant', content: r2.text }, { role: 'user', content: 'Go on.' }]));
  assert.strictEqual(strip(r3.sent[0].messages.slice(0, sent2.length)), strip(sent2));
  assert.ok(marksIn(r3.sent[0]).some((x) => x.startsWith('msg[')), 'and the history is marked for the cache: ' + marksIn(r3.sent[0]).join(','));
});

test('commands: a streamed reply starts with the proxy note; dice that cannot be read are explained', async () => {
  const chat = longChat(2);
  const r = await post('cmd-stream', chatRequest([...chat, { role: 'user', content: 'I try the lock. //dice_roll d20' }], { stream: true }));
  assert.ok(/^\u200b<proxy>\n🎲 d20 roll: \d+\n\u200b<\/proxy>\n\nok$/.test(r.text), JSON.stringify(r.text));
  assert.strictEqual(r.chunks[0].choices[0].delta.role, 'assistant');

  const bad = await post('cmd-stream', chatRequest([...chat, { role: 'user', content: 'I try again. //dice_roll lots' }]));
  assert.ok(bad.text.includes('Could not read the dice "lots"') && bad.text.endsWith('\n\nok'), bad.text);
  assert.strictEqual(textOf(bad.sent[0].messages[bad.sent[0].messages.length - 1]), 'I try again. lots', 'a word that is not dice stays in the message');
});

test('commands: //dice_char adds a hidden roll for this turn only, behind every cache mark, and never to the remembered history', async () => {
  const chat = longChat(6);
  const lastOf = (r) => r.sent[0].messages[r.sent[0].messages.length - 1];
  const hidden = (r) => lastOf(r).content.filter((b) => b.text.startsWith('[Hidden dice'));

  const r0 = await post('cmd-char', chatRequest([...chat.slice(0, -2), { role: 'user', content: 'Warm-up.' }]));
  assert.strictEqual(hidden(r0).length, 0, 'off to begin with');

  const on = await post('cmd-char', chatRequest([...chat, { role: 'user', content: '//dice_char on' }]));
  assert.strictEqual(on.sent.length, 0, 'switching it on costs nothing');
  assert.ok(on.text.includes('Character dice on'), on.text);

  const hist = [...chat, { role: 'user', content: '//dice_char on' }, { role: 'assistant', content: on.text }];
  const r1 = await post('cmd-char', chatRequest([...hist, { role: 'user', content: 'I walk in.' }]));
  assert.strictEqual(hidden(r1).length, 1);
  assert.ok(/d20 roll for this turn is ([1-9]|1\d|20)\./.test(hidden(r1)[0].text), hidden(r1)[0].text);
  const blocks = lastOf(r1).content;
  assert.strictEqual(blocks[blocks.length - 1], hidden(r1)[0], 'the roll is the very last thing in the request');
  assert.ok(!hidden(r1)[0].cache_control, 'and carries no cache mark');
  assert.ok(!r1.text.includes('proxy>'), 'the roll is not shown to the user');

  const hist2 = [...hist, { role: 'user', content: 'I walk in.' }, { role: 'assistant', content: r1.text }];
  const r2 = await post('cmd-char', chatRequest([...hist2, { role: 'user', content: 'I sit down.' }]));
  assert.strictEqual(hidden(r2).length, 1, 'a new roll every turn');
  const earlier = r2.sent[0].messages.slice(0, -1);
  assert.ok(!JSON.stringify(earlier).includes('Hidden dice'), 'last turn\'s roll is not sent again');
  assert.strictEqual(strip(earlier.slice(0, r1.sent[0].messages.length - 1)), strip(r1.sent[0].messages.slice(0, -1)), 'the history before it is unchanged');
  assert.strictEqual(textOf(earlier[earlier.length - 2]), 'I walk in.', 'the earlier message is sent as the user wrote it');

  const off = await post('cmd-char', chatRequest([...hist2, { role: 'user', content: 'I sit down. //dice_char off' }]));
  assert.strictEqual(hidden(off).length, 0);
  assert.ok(off.text.startsWith(NOTE('Character dice off. No more hidden rolls for the character.') + '\n\n'), off.text);

  const once = await post('cmd-char', chatRequest([...hist2, { role: 'user', content: 'I sit down. //dice_char this' }]));
  assert.strictEqual(hidden(once).length, 1, '"this" rolls for one message');
  assert.strictEqual(once.text, 'ok');
  const after = await post('cmd-char', chatRequest([...hist2, { role: 'user', content: 'I sit down. //dice_char this' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'Next.' }]));
  assert.strictEqual(hidden(after).length, 0, 'and not for the one after');
});

test('commands: after a restart //dice_char is read back from the chat', async () => {
  const chat = [...longChat(2), { role: 'user', content: 'Let us play. //dice_char on' }, { role: 'assistant', content: NOTE('Character dice on.') + '\n\nFine.' }];
  proxy.chatPrefs.clear();
  const r = await post('cmd-restart', chatRequest([...chat, { role: 'user', content: 'I open the door.' }]));
  const last = r.sent[0].messages[r.sent[0].messages.length - 1];
  assert.ok(textOf(last).includes('[Hidden dice'), textOf(last));
  assert.strictEqual(textOf(r.sent[0].messages[r.sent[0].messages.length - 3]), 'Let us play.');
  assert.strictEqual(textOf(r.sent[0].messages[r.sent[0].messages.length - 2]), 'Fine.');
});

test('commands: a trimmed chat that starts with the proxy\'s own answer, or with the reply to a dice roll', () => {
  const sent = (chat) => {
    const oa = chatRequest(chat);
    proxy.applyCommands(oa, 'cmd-trim', 'test');
    return proxy.openaiToAnthropic(oa).messages.map((m) => `${m.role}: ${textOf(m)}`);
  };
  const rest = [{ role: 'user', content: 'Go on.' }, { role: 'assistant', content: 'Fine.' }, { role: 'user', content: 'And?' }];
  assert.deepStrictEqual(sent([{ role: 'user', content: '.' }, { role: 'assistant', content: NOTE('Character dice on.') }, ...rest]),
    ['user: Go on.', 'assistant: Fine.', 'user: And?'], 'the filler goes with the answer it stood in front of');
  assert.deepStrictEqual(sent([{ role: 'user', content: '.' }, { role: 'assistant', content: NOTE('🎲 d20 roll: 7') + '\n\nHe ducks.' }, ...rest]),
    ['user: .', 'assistant: He ducks.', 'user: Go on.', 'assistant: Fine.', 'user: And?'], 'a dice result is not hung on a message that did not ask for it');
  assert.deepStrictEqual(sent([{ role: 'user', content: '... //dice_roll d20' }, { role: 'assistant', content: NOTE('🎲 d20 roll: 7') + '\n\nHe ducks.' }, ...rest]).slice(0, 2),
    ['user: ...\n\n[Dice rolled by the system for this message, not chosen by the user: d20 roll: 7.]', 'assistant: He ducks.']);
});

test('COMMANDS=off leaves the messages as they are', () => {
  const script = `
    const p = require(${JSON.stringify(path.join(__dirname, '..', 'server.js'))});
    const oa = { model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'Hi //help //dice_roll d20' }] };
    const before = JSON.stringify(oa);
    if (p.applyCommands(oa, 'k', 't') !== null) throw new Error('commands handled with COMMANDS=off');
    if (JSON.stringify(oa) !== before) throw new Error('message changed with COMMANDS=off');
    console.log('ok');`;
  const out = execFileSync(process.execPath, ['-e', script], { env: { ...process.env, COMMANDS: 'off', DEBUG_PREFIX: 'false' } }).toString();
  assert.strictEqual(out.trim(), 'ok');
});

(async () => {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  proxySystem = load('system');
  proxyNoLore = load(undefined, 'off');
  proxy = load();
  await new Promise((r) => proxy.server.listen(0, '127.0.0.1', r));
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${name}\n     ${String(e && e.message).slice(0, 1500).replace(/\n/g, '\n     ')}`);
    }
  }
  proxy.server.close();
  mock.close();
  if (typeof proxy.server.closeAllConnections === 'function') proxy.server.closeAllConnections();
  console.log(`\n${tests.length - failed} of ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
