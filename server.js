#!/usr/bin/env node
'use strict';
/**
 * Claude prompt-caching proxy for JanitorAI
 * ------------------------------------------
 * Sits between JanitorAI (or any client) and api.anthropic.com and adds
 * prompt-caching breakpoints (cache_control) to every request, so the
 * character card, persona and chat history are read from Anthropic's cache
 * at a fraction of the price instead of being re-billed in full every turn.
 *
 * Endpoints (all accept the URL with or without the "/v1" prefix)
 *   POST /                         OpenAI format (what JanitorAI's "Proxy" mode sends)
 *   POST /chat/completions         OpenAI format  -> translated to Anthropic (+ caching), response translated back
 *   POST /messages                 Anthropic format -> forwarded as-is (+ caching)
 *   GET  /models                   forwarded to Anthropic
 *   GET  /                         setup page (shows exactly what to type into JanitorAI)
 *   GET  /health                   JSON health for Render
 *   GET  /stats                    cumulative usage / savings since the process started
 *
 * Zero dependencies. Needs Node 18+.
 */

const http = require('http');
const crypto = require('crypto');

// ----------------------------------------------------------------------------
// Configuration (environment variables)
// ----------------------------------------------------------------------------
const env = (k, d = '') => (process.env[k] === undefined ? d : String(process.env[k])).trim();

const PORT = parseInt(env('PORT', '10000'), 10);
const UPSTREAM = env('ANTHROPIC_BASE_URL', 'https://api.anthropic.com').replace(/\/+$/, '');
const ANTHROPIC_API_KEY = env('ANTHROPIC_API_KEY');
const PROXY_KEY = env('PROXY_KEY');
const CACHE_TTL = env('CACHE_TTL', '5m').toLowerCase() === '1h' ? '1h' : '5m';
const DEFAULT_MAX_TOKENS = parseInt(env('DEFAULT_MAX_TOKENS', '2048'), 10) || 2048;
const ANTHROPIC_VERSION = env('ANTHROPIC_VERSION', '2023-06-01');
const LOG_REQUESTS = env('LOG_REQUESTS', 'true').toLowerCase() !== 'false';
const PROXY_ADMIN = env('PROXY_ADMIN');
// Effort for models with always-on adaptive thinking (5.x). Effort shapes the whole reply, not only
// the thinking: "low" gave thin scenes with few characters, so "medium" is the default.
// Allowed: low | medium | high | xhigh | max | "" (empty = leave the model's own default).
const EFFORT = (() => { const e = env('EFFORT', 'medium').toLowerCase(); return ['low', 'medium', 'high', 'xhigh', 'max'].includes(e) ? e : ''; })();
// Extra max_tokens granted on thinking models so the reply isn't cut off before any text appears.
const THINKING_HEADROOM = Math.max(0, parseInt(env('THINKING_HEADROOM', '2048'), 10) || 0);
// CACHE=off sends requests without cache breakpoints, at the normal input price.
// Use it while the cache is not hitting, because a cache write costs more than plain input.
const CACHING = env('CACHE', 'on').toLowerCase() !== 'off';
// When the frontend trims the start of the chat, the proxy keeps the history it sends
// stable by dropping everything before an "anchor" message. ANCHOR_DROP is how far into
// the incoming history a new anchor is placed (0.33 = drop the oldest third).
// 0 = never drop anything (a trimmed history is then not cached).
const ANCHOR_DROP = (() => { const v = parseFloat(env('ANCHOR_DROP', '0.33')); return Number.isFinite(v) ? Math.min(0.9, Math.max(0, v)) : 0.33; })();
// DEBUG_PREFIX prints one line per request saying what changed in the prompt since the previous
// request (it includes a short snippet of prompt text). Set DEBUG_PREFIX=false to silence it.
const DEBUG_PREFIX = env('DEBUG_PREFIX', 'true').toLowerCase() !== 'false';
// Where the part of the system text that changes from turn to turn (lorebook, memory,
// scenario: everything after the stable prefix) is sent.
//   end    : in front of the user's newest message, after the history. The history
//            then stays cacheable even though that text changes every turn.
//   system : left in the system prompt, where the frontend put it. The history is
//            then only cached on turns where the whole system text is unchanged.
const VOLATILE_PLACEMENT = env('VOLATILE_PLACEMENT', 'end').toLowerCase() === 'system' ? 'system' : 'end';
// Lorebook text that comes back word for word every turn is sent as a second cached
// system block instead of at full price (only with VOLATILE_PLACEMENT=end).
// LORE_CACHE=off sends all of the changing text after the history, as before.
const LORE_CACHE = env('LORE_CACHE', 'on').toLowerCase() !== 'off';
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const VERSION = (() => { try { return require('./package.json').version; } catch { return 'dev'; } })();

// How clients authenticate:
//   * an Anthropic key (sk-ant-...) in the API-key field is always forwarded as-is
//   * anything else must equal PROXY_KEY, and the server-side ANTHROPIC_API_KEY is used
// A half-configured server (one of the two set, the other empty) still starts and
// explains itself on the landing page instead of crashing the deploy.
const SERVER_KEY_USABLE = Boolean(ANTHROPIC_API_KEY && PROXY_KEY);
const CONFIG_WARNINGS = [];
if (ANTHROPIC_API_KEY && !PROXY_KEY) {
  CONFIG_WARNINGS.push('ANTHROPIC_API_KEY is set but PROXY_KEY is empty, so the stored key is NOT being used (that would let anyone with this URL spend your money). Set PROXY_KEY in the Environment tab, or put your Anthropic key directly into JanitorAI instead.');
}
if (PROXY_KEY && !ANTHROPIC_API_KEY) {
  CONFIG_WARNINGS.push('PROXY_KEY is set but ANTHROPIC_API_KEY is empty. Add your Anthropic key (sk-ant-...) in the Environment tab, otherwise the PROXY_KEY cannot be used.');
}
if (ANTHROPIC_API_KEY && !/^sk-ant-/.test(ANTHROPIC_API_KEY)) {
  CONFIG_WARNINGS.push('ANTHROPIC_API_KEY does not look like an Anthropic key (they start with "sk-ant-"). Double-check it in the Environment tab.');
}
if (PROXY_KEY && /^sk-ant-/.test(PROXY_KEY)) {
  CONFIG_WARNINGS.push('PROXY_KEY looks like an Anthropic key. It should be a password you make up; the Anthropic key goes in ANTHROPIC_API_KEY.');
}
if (PROXY_KEY && PROXY_KEY.length < 12) {
  CONFIG_WARNINGS.push('PROXY_KEY is very short. Anyone who guesses it can spend on your Anthropic key; use at least 12 random characters.');
}

// ----------------------------------------------------------------------------
// Small helpers
// ----------------------------------------------------------------------------
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const nowSec = () => Math.floor(Date.now() / 1000);
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function corsHeaders(req) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers':
      req.headers['access-control-request-headers'] ||
      'Authorization, Content-Type, x-api-key, anthropic-version, anthropic-beta, anthropic-dangerous-direct-browser-access',
    'Access-Control-Max-Age': '86400',
  };
}

function sendJson(req, res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...corsHeaders(req),
  });
  res.end(body);
}

// Error in the shape each client expects.
//   anthropic : {type:"error", error:{type, message}}
//   openai    : {error:{message, type, code}}
//   test      : {error:"PROXY ERROR <status>: <message>"}   (JanitorAI's "Test" button shows this string)
function sendError(req, res, status, message, format, type) {
  const t = type || (status === 401 ? 'authentication_error' : status === 400 ? 'invalid_request_error' : status === 404 ? 'not_found_error' : 'api_error');
  if (format === 'test') return sendJson(req, res, status, { error: `PROXY ERROR ${status}: ${message}` });
  if (format === 'openai') return sendJson(req, res, status, { error: { message, type: t, code: status === 401 ? 'invalid_api_key' : null, param: null } });
  return sendJson(req, res, status, { type: 'error', error: { type: t, message } });
}

function publicUrl(req) {
  const proto = (req.headers['x-forwarded-proto'] || '').toString().split(',')[0].trim() || 'http';
  const host = (req.headers['x-forwarded-host'] || req.headers['host'] || `localhost:${PORT}`).toString().split(',')[0].trim();
  return `${proto}://${host}`;
}

function incomingKey(req) {
  const x = (req.headers['x-api-key'] || '').toString().trim();
  if (x) return x;
  const auth = (req.headers['authorization'] || '').toString().trim();
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  return m ? m[1].trim() : auth; // some clients send the bare key without "Bearer"
}

function safeEqual(a, b) {
  const ba = Buffer.from(a), bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// Decide which key goes upstream. Never logs keys.
function resolveUpstreamKey(req) {
  const key = incomingKey(req).replace(/,.*$/, '').trim(); // ignore GFJ-style "key1,key2" lists: use the first
  if (!key) {
    return { error: SERVER_KEY_USABLE
      ? 'No API key received. Put your PROXY_KEY (the password you set on Render) into JanitorAI\'s API key field.'
      : 'No API key received. Put your Anthropic API key (sk-ant-...) into JanitorAI\'s API key field.' };
  }
  if (/^sk-ant-/i.test(key)) return { key, tag: key.slice(-4), via: 'own key' };
  if (SERVER_KEY_USABLE && safeEqual(key, PROXY_KEY)) return { key: ANTHROPIC_API_KEY, tag: 'proxy', via: 'PROXY_KEY' };
  if (PROXY_KEY && !ANTHROPIC_API_KEY) return { error: 'The proxy has a PROXY_KEY but no ANTHROPIC_API_KEY. Add your Anthropic key in the Render Environment tab.' };
  if (SERVER_KEY_USABLE) return { error: 'Wrong key. The API key field must contain the PROXY_KEY you set on Render (or an Anthropic key starting with sk-ant-).' };
  return { error: 'That is not an Anthropic key (they start with "sk-ant-"). If you meant to use a server-side key, set ANTHROPIC_API_KEY and PROXY_KEY on Render.' };
}

// Accept a few spellings JanitorAI users commonly type.
function normaliseModel(model) {
  let m = String(model || '').trim();
  m = m.replace(/^anthropic\//i, '');                 // OpenRouter style
  m = m.replace(/^(claude-[a-z]+-\d)\.(\d)/i, '$1-$2'); // claude-sonnet-5.5 -> claude-sonnet-5-5
  return m;
}

// ----------------------------------------------------------------------------
// Model compatibility
// ----------------------------------------------------------------------------
// The current 5.x models (Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable/Mythos) return a
// 400 for `temperature`/`top_p`/`top_k`, for `thinking: disabled/enabled`, and for a
// history that ends with an assistant message; adaptive thinking is always on and
// its tokens count against max_tokens.  JanitorAI sends temperature on every
// request, so the proxy strips what the model will not accept.  Anything it does
// not know in advance it learns from the first 400 (per model, until restart).
const RESTRICTED_5X = /^claude-(opus-5-5|sonnet-5-5|haiku-5-5|fable-|mythos-)/i;
const modelQuirks = new Map(); // model -> Set('sampling' | 'effort' | 'thinking')
const quirksOf = (model) => { let s = modelQuirks.get(model); if (!s) { s = new Set(); modelQuirks.set(model, s); } return s; };

// Mutates body. Returns a list of human-readable adjustments (for logs).
function applyModelCompat(body) {
  const notes = [];
  const model = body.model || '';
  const q = quirksOf(model);
  const restricted = RESTRICTED_5X.test(model);

  if (restricted || q.has('sampling')) {
    for (const k of ['temperature', 'top_p', 'top_k']) if (k in body) { delete body[k]; notes.push(`dropped ${k}`); }
  }
  if (body.thinking && (restricted || q.has('thinking')) && ['disabled', 'enabled'].includes(body.thinking.type)) {
    delete body.thinking; notes.push('dropped thinking config (always-on model)');
  }
  if (restricted) {
    if (EFFORT && !q.has('effort') && !(body.output_config && body.output_config.effort)) {
      body.output_config = { ...(body.output_config || {}), effort: EFFORT };
      notes.push(`effort=${EFFORT}`);
    }
    if (THINKING_HEADROOM && Number.isFinite(body.max_tokens) && !body.__headroomApplied) {
      body.max_tokens += THINKING_HEADROOM;
      Object.defineProperty(body, '__headroomApplied', { value: true, enumerable: false });
      notes.push(`max_tokens +${THINKING_HEADROOM} for thinking`);
    }
  }
  return notes;
}

// Inspect a 400 from Anthropic; if it is about a parameter we can drop, drop it,
// remember the quirk for this model, and say so. Returns null if nothing to fix.
function learnFrom400(body, errorText) {
  let msg = errorText;
  try { const j = JSON.parse(errorText); msg = (j.error && j.error.message) || errorText; } catch { /* keep */ }
  const q = quirksOf(body.model || '');
  if (/temperature|top_p|top_k|sampling/i.test(msg) && ['temperature', 'top_p', 'top_k'].some((k) => k in body)) {
    for (const k of ['temperature', 'top_p', 'top_k']) delete body[k];
    q.add('sampling');
    return 'dropped temperature/top_p/top_k';
  }
  if (/output_config|effort/i.test(msg) && body.output_config) {
    delete body.output_config;
    q.add('effort');
    return 'dropped output_config.effort';
  }
  if (/thinking/i.test(msg) && body.thinking) {
    delete body.thinking;
    q.add('thinking');
    return 'dropped thinking config';
  }
  return null;
}

// POST to Anthropic, retrying up to twice after a 400 that learnFrom400 can fix.
async function postWithCompat(body, auth, req, signal) {
  for (let attempt = 0; ; attempt++) {
    const upstream = await callAnthropic('/v1/messages', body, auth.key, req, signal);
    if (upstream.status !== 400 || attempt >= 2) return upstream;
    const text = await upstream.text();
    const fix = learnFrom400(body, text);
    if (!fix) return new Response(text, { status: 400, headers: upstream.headers });
    if (LOG_REQUESTS) console.log(`[compat key=…${auth.tag}] ${body.model}: ${fix} after a 400, retrying`);
  }
}

// ----------------------------------------------------------------------------
// Prompt-caching planner
// ----------------------------------------------------------------------------
//
// Anthropic's cache is a prefix match: a cache entry written at a marked block is
// only read back when a later request is byte-identical up to that block (it looks
// back at most 20 blocks from each mark for an earlier write).  A write costs more
// than plain input (1.25x for 5m, 2x for 1h), so a mark on text that changes next
// turn is money spent for nothing.  Limits: at most 4 marks per request, and a
// prefix shorter than the model's minimum is silently not cached.
//
// A roleplay frontend breaks the prefix in two places:
//   * the system text: lorebook / memory entries get inserted in the middle of
//     the bot definition and change from turn to turn;
//   * the chat history: it is trimmed to a fixed size, so its first message
//     changes as the chat grows.
//
// So the proxy only marks what has already proven stable, per API key:
//   1. Nothing is marked on the first request after a restart.
//   2. System: the part of the system text that was identical in every request so
//      far (cut back to a line break) is sent as its own block and marked; the
//      rest follows unmarked.
//   3. Changing system text: with VOLATILE_PLACEMENT=end (the default) everything
//      after the stable prefix is taken out of the system prompt and sent in front
//      of the user's newest message, so that the history before it stays cacheable.
//   4. History: the proxy remembers the history it sent and only ever adds to the
//      end of it, whatever the frontend trims at the front. Once it has outgrown
//      the largest history the frontend ever sent, the oldest ANCHOR_DROP of it is
//      dropped. The end of the history is then marked (the last stable message, or
//      the last three while the number of re-injected trailing messages is unknown).
//   5. Repeating lore: stretches of the changing system text that came back word
//      for word in consecutive requests are sent as a second marked system block,
//      in front of the history. A stretch is checked against the incoming text on
//      every request and is left out of that block as soon as it is missing.
//   6. Guards: three marked requests in a row without a cache read switch marking
//      off until the prefix matches the previous request again. Separately, history
//      marks stop for a while when the history is written but rarely read back, and
//      the lore block is given up for a while when it keeps changing.

const CACHEABLE_TYPES = new Set(['text', 'image', 'document', 'tool_use', 'tool_result']);
const START_PLACEHOLDER = '[Start of conversation]';
const TTL_MS = CACHE_TTL === '1h' ? 60 * 60 * 1000 : 5 * 60 * 1000;
const GUARD_MISSES = 3;       // marked requests in a row without a cache read before marking stops
const GUARD_MAX_COOLDOWN = 64;
const MIN_KEPT_MESSAGES = 4;  // an anchor never leaves fewer messages than this
const TRAILING_SLACK = 3;     // trailing messages the frontend may re-inject or rewrite each turn
const HEAD_SLACK = 2;         // leading incoming messages that may differ from the remembered ones (pinned or rewritten by the frontend)
const LORE_MIN_RUN = 800;     // a repeating stretch of lore must be at least this long (chars) to be cached
const LORE_MIN_TOTAL = 4000;  // and all stretches together at least this long
const LORE_BUILD_MIN = 20000; // repeating lore worth writing the history to the cache again for
const LORE_STALE_MAX = 12;    // requests a cached stretch may stay after the frontend stopped sending it
const LORE_STALE_SHARE = 0.3; // or this share of the cached lore: then the blocks are rebuilt at once
const LORE_DROP_WINDOW = 10;  // requests
const LORE_MAX_DROPS = 3;     // this many forced rebuilds within the window: give the lore blocks up for a while
const LORE_OFF_REQUESTS = 30;
const ELIDED = '[…]\n';       // stands where cached lore was taken out of the changing text
const HIST_PROBE = 6;         // history marks are judged over this many marked requests
const HIST_MIN_HITS = 2;      // fewer reads than this among them: stop marking the history for a while
const HIST_OFF_REQUESTS = 20; // doubled each time it happens again, up to 160

// Minimum cacheable prefix in tokens, by model-id fragment (first match wins).
// From the prompt caching docs, "Cache limitations", Dec 2026.
const MIN_CACHE_TOKENS = [
  ['sonnet-5-5', 512], ['haiku-5-5', 512], ['opus-5', 512], ['fable-5', 512], ['mythos-5', 512],
  ['mythos-preview', 2048], ['opus-4-7', 2048], ['haiku-3-5', 2048], ['3-5-haiku', 2048],
  ['opus-4-6', 4096], ['opus-4-5', 4096], ['haiku-4-5', 4096],
  ['opus-4', 1024], ['sonnet-5', 1024], ['sonnet-4', 1024],
];
// The proxy counts characters, not tokens. 5 characters per token is on the safe
// side for prose, and a mark on a prefix that is still too short costs nothing.
function minCacheChars(model) {
  const m = String(model || '').toLowerCase();
  const hit = MIN_CACHE_TOKENS.find(([frag]) => m.includes(frag));
  return (hit ? hit[1] : 4096) * 5;
}

function cacheControl() {
  return CACHE_TTL === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
}

function isCacheable(block) {
  if (!block || typeof block !== 'object' || !CACHEABLE_TYPES.has(block.type)) return false;
  if (block.type === 'text') return typeof block.text === 'string' && block.text.trim().length > 0;
  return true;
}

function clientAlreadyCaches(body) {
  if (body.cache_control) return true;
  const scan = (arr) => Array.isArray(arr) && arr.some((b) => b && typeof b === 'object' && b.cache_control);
  if (scan(body.system) || scan(body.tools)) return true;
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) if (m && scan(m.content)) return true;
  }
  return false;
}

// Mark the last cacheable block of a content array. Returns true if a new mark was added.
function markLast(blocks, cc) {
  if (!Array.isArray(blocks)) return false;
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (isCacheable(blocks[i])) {
      if (blocks[i].cache_control) return false; // already marked
      blocks[i].cache_control = cc;
      return true;
    }
  }
  return false;
}

// Normalise string content into block arrays (semantically identical for the API).
function normaliseForCaching(body) {
  if (typeof body.system === 'string') {
    body.system = body.system.trim().length ? [{ type: 'text', text: body.system }] : undefined;
  }
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) {
      if (m && typeof m.content === 'string') m.content = [{ type: 'text', text: m.content }];
    }
  }
}

const placeholderMessage = () => ({ role: 'user', content: [{ type: 'text', text: START_PLACEHOLDER }] });

function isPlaceholder(m) {
  const c = m && m.content;
  return Boolean(m && m.role === 'user' && Array.isArray(c) && c.length === 1 && c[0] && c[0].type === 'text' && c[0].text === START_PLACEHOLDER);
}

function isPlainUser(m) {
  return Boolean(m && m.role === 'user' && Array.isArray(m.content) && !m.content.some((b) => b && b.type === 'tool_result'));
}

const messageSig = (m) => sha1((m && m.role) + ':' + JSON.stringify((m && m.content) || null));

function commonPrefixLen(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

function lcpLength(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

function arraysEqual(a, b) {
  return a.length === b.length && lcpLength(a, b) === a.length;
}

// Index where `needle` occurs as a run of consecutive items in `hay`, or -1.
function findRun(hay, needle) {
  if (!needle.length) return -1;
  for (let i = 0; i + needle.length <= hay.length; i++) {
    let j = 0;
    while (j < needle.length && hay[i + j] === needle[j]) j++;
    if (j === needle.length) return i;
  }
  return -1;
}

// Cut `n` back to just after the nearest line break (or space), so that a few
// characters that happen to match after the real change do not move the cut.
function snapToBoundary(text, n) {
  n = Math.min(n, text.length);
  if (n <= 0) return 0;
  for (const ch of ['\n', ' ']) {
    const i = text.lastIndexOf(ch, n - 1);
    if (i >= 0 && n - (i + 1) <= 4096) return i + 1;
  }
  const c = text.charCodeAt(n - 1);
  return c >= 0xd800 && c <= 0xdbff ? n - 1 : n; // never split a surrogate pair
}

// Split the system blocks at character `cut` and mark the part before it.
function markSystemPrefix(body, cut, cc) {
  const out = [];
  let pos = 0;
  let marked = false;
  for (const b of body.system) {
    const end = pos + b.text.length;
    if (!marked && cut > pos && cut < end) {
      out.push({ ...b, text: b.text.slice(0, cut - pos), cache_control: cc });
      const rest = b.text.slice(cut - pos);
      if (rest.trim().length) out.push({ ...b, text: rest });
      marked = true;
    } else if (!marked && cut === end && isCacheable(b)) {
      out.push({ ...b, cache_control: cc });
      marked = true;
    } else {
      out.push(b);
    }
    pos = end;
  }
  if (marked) body.system = out;
  return marked;
}

// Given message-signature lists for the previous and current request of the
// same chat, work out how many trailing messages are re-injected each turn.
function detectTrailing(prev, cur) {
  if (arraysEqual(prev, cur)) return null; // regenerate / retry: nothing new to learn
  for (let t = TRAILING_SLACK; t >= 0; t--) {
    if (t >= prev.length || t >= cur.length) continue;
    const prevBody = prev.slice(0, prev.length - t);
    const curBody = cur.slice(0, cur.length - t);
    const tailMatches = t === 0 || arraysEqual(prev.slice(prev.length - t), cur.slice(cur.length - t));
    if (tailMatches && curBody.length > prevBody.length && lcpLength(prevBody, curBody) === prevBody.length) return t;
  }
  return null;
}

// --- remembered history -----------------------------------------------------
// The frontend trims the chat to a size that depends on how much other text it
// sends that turn, so the history it sends starts at a different message from one
// request to the next. The proxy keeps its own copy of the history it sent and
// only ever adds to the end of it, so what goes upstream stays cacheable. When the
// copy has grown past the largest history the frontend ever sent, the oldest part
// is dropped (a "re-anchor"; the one turn on which the history is written again).

function messageInfo(m) {
  const json = JSON.stringify((m && m.content) || null);
  return { sig: sha1((m && m.role) + ':' + json), chars: json.length };
}

const sumOf = (arr) => arr.reduce((a, b) => a + b, 0);

function newHistory(msgs, infos) {
  const chars = infos.map((i) => i.chars);
  return { msgs: msgs.slice(), sigs: infos.map((i) => i.sig), chars, cap: sumOf(chars), trimming: false };
}

// Where the incoming list lines up with the remembered one: the offset d for
// which the most messages satisfy remembered[j + d] === incoming[j]. null = no overlap.
function bestOffset(histSigs, sigs) {
  const pos = new Map();
  histSigs.forEach((x, i) => { const l = pos.get(x); if (l) l.push(i); else pos.set(x, [i]); });
  const votes = new Map();
  sigs.forEach((x, j) => { for (const i of pos.get(x) || []) votes.set(i - j, (votes.get(i - j) || 0) + 1); });
  let best = null;
  let bestVotes = 0;
  for (const [d, v] of votes) {
    if (v > bestVotes || (v === bestVotes && Math.abs(d) < Math.abs(best))) { best = d; bestVotes = v; }
  }
  return bestVotes >= Math.min(2, histSigs.length, sigs.length) ? best : null;
}

// Brings the remembered history up to date with the incoming list: keeps what was
// remembered up to the first message that differs, then follows the incoming list.
// Returns null if the two do not overlap (another chat), otherwise
//   start     : index in the incoming list of the first remembered message
//               (negative = that many remembered messages are older than the list)
//   continues : the old messages are all still there, apart from a few at the very end
//   head      : leading incoming messages that differ from the remembered ones and were
//               left out in favour of the remembered ones
function reconcileHistory(hist, msgs, infos) {
  const sigs = infos.map((i) => i.sig);
  const d = bestOffset(hist.sigs, sigs);
  if (d === null) return null;
  // When the list starts later than the remembered history, its first message or
  // two may be something the frontend pins or rewrites there. Skip those.
  let head = 0;
  if (d > 0) {
    while (head < HEAD_SLACK && head < sigs.length && head + d < hist.sigs.length && hist.sigs[head + d] !== sigs[head]) head++;
  }
  let i = Math.max(0, d) + head;
  while (i < hist.sigs.length && i - d < sigs.length && hist.sigs[i] === sigs[i - d]) i++;
  // Remembered messages older than the incoming list are only sent again when the
  // list plainly belongs to the same chat: it agrees with what is remembered on
  // everything but its last few messages. Otherwise trust the incoming list alone.
  if (d > 0 && i - d < Math.max(3, sigs.length - 1 - TRAILING_SLACK)) return null;
  const continues = i >= hist.sigs.length - TRAILING_SLACK;
  hist.msgs = hist.msgs.slice(0, i).concat(msgs.slice(i - d));
  hist.sigs = hist.sigs.slice(0, i).concat(sigs.slice(i - d));
  hist.chars = hist.chars.slice(0, i).concat(infos.slice(i - d).map((x) => x.chars));
  return { start: -d, continues, head };
}

// Index to cut the remembered history at so that about `keepChars` remain,
// moved to a plain user message. 0 = keep everything.
function pickCut(hist, keepChars) {
  const n = hist.msgs.length;
  const hi = n - MIN_KEPT_MESSAGES;
  if (hi < 1) return 0;
  let cut = n;
  let kept = 0;
  while (cut > 0 && kept + hist.chars[cut - 1] <= keepChars) { cut--; kept += hist.chars[cut]; }
  cut = clamp(cut, 1, hi);
  for (let i = cut; i <= hi; i++) if (isPlainUser(hist.msgs[i])) return i;
  for (let i = cut - 1; i >= 1; i--) if (isPlainUser(hist.msgs[i])) return i;
  return 0;
}

function cutHistory(hist, cut) {
  hist.msgs = hist.msgs.slice(cut);
  hist.sigs = hist.sigs.slice(cut);
  hist.chars = hist.chars.slice(cut);
}

// The text taken out of the system prompt, as the first block of the last user message.
function volatileBlock(text) {
  return {
    type: 'text',
    text: '[Additional context for this turn, taken from the bot\'s setup (world information, memory, scenario). It comes from the system, not from the user.]\n'
      + text.trim()
      + '\n[End of additional context. The user\'s message follows.]\n\n',
  };
}

// --- repeating lore ----------------------------------------------------------
// The changing system text is mostly lorebook entries. Many of them come back word
// for word on every turn, only at a different place. Stretches that did so are
// sent as cached system blocks; only what is left over goes after the history.
//
// Changing a cached block means the history behind it is written to the cache
// again, which costs more than the block saves. So a stretch the frontend stops
// sending stays in its block until the history is written again anyway (it drops
// its oldest part every few turns), or for LORE_STALE_MAX requests at most.
// Two blocks: `core` holds what has been there since the start and only ever
// shrinks; `extra` holds what started repeating later and is rebuilt each time.

const splitLines = (s) => s.match(/[^\n]*\n|[^\n]+$/g) || [];
const charsOf = (lines) => sumOf(lines.map((l) => l.length));
const blockText = (lines) => lines.map((l) => (l.endsWith('\n') ? l : l + '\n')).join('');

// The lines of `text` that sit in a stretch of at least LORE_MIN_RUN characters
// in which every line was in the previous request too.
function repeatingLines(text, linesBefore) {
  const out = [];
  let run = [];
  let len = 0;
  const flush = () => { if (len >= LORE_MIN_RUN) out.push(...run); run = []; len = 0; };
  for (const line of splitLines(text)) {
    if (linesBefore.has(line)) { run.push(line); len += line.length; } else flush();
  }
  flush();
  return out;
}

// Takes the cached lines out of `text`. Returns the pieces of text that are left,
// and which cached lines the text no longer has (each line counts as often as it occurs).
function coverLines(text, cached) {
  const want = new Map();
  for (const l of cached) want.set(l, (want.get(l) || 0) + 1);
  const pieces = [];
  let cur = '';
  for (const line of splitLines(text)) {
    const n = want.get(line);
    if (n) { want.set(line, n - 1); if (cur) { pieces.push(cur); cur = ''; } } else cur += line;
  }
  if (cur) pieces.push(cur);
  const gone = new Map([...want].filter(([, n]) => n > 0));
  let missingChars = 0;
  for (const [l, n] of gone) missingChars += l.length * n;
  // The cached lines that are still there, in their cached order.
  const present = (lines) => { const left = new Map(gone); return lines.filter((l) => { const n = left.get(l); if (!n) return true; left.set(l, n - 1); return false; }); };
  return { pieces: pieces.filter((x) => x.trim().length), missingChars, missing: [...gone.keys()], present };
}

// The text that is left, with a marker where something was taken out.
function joinPieces(pieces) {
  let out = '';
  pieces.forEach((piece, i) => {
    if (i > 0) out += (out.endsWith('\n') ? '' : '\n') + ELIDED;
    out += piece;
  });
  return out;
}

// --- per-API-key memory ----------------------------------------------------
const MAX_KEYS = 100; // each key remembers one chat's history
const memory = new Map(); // keyHash -> see getMemory

function getMemory(keyHash) {
  let m = memory.get(keyHash);
  if (m) {
    memory.delete(keyHash); // refresh LRU position
  } else {
    m = {
      n: 0,             // requests seen
      prev: null,       // the previous request: { sysText, sysBlocks, inSigs, sentSigs, at, stableLen, lore, marked, histMarked }
      stableRaw: null,  // shortest common system prefix seen between consecutive requests (chars)
      hist: null,       // the history as sent upstream: { msgs, sigs, chars, cap, trimming }
      learnedT: null,   // trailing messages the frontend re-injects every turn
      lore: null,       // repeating lines of the changing system text: { core, extra, staleSince, flaky }
      loreDrops: [],    // request numbers at which the lore blocks had to be rebuilt off schedule
      loreOffUntil: 0,  // no lore block up to this request number
      histLog: [],      // for the last marked requests: was the history read from the cache
      histOffUntil: 0,  // no history marks up to this request number
      histTrips: 0,
      guard: { misses: 0, off: false, trips: 0, cooldown: 1, offCount: 0 },
    };
    if (memory.size >= MAX_KEYS) memory.delete(memory.keys().next().value);
  }
  memory.set(keyHash, m);
  return m;
}

// Called with the usage of a finished request. Counts marked requests that read
// nothing from the cache and switches marking off after GUARD_MISSES in a row.
//
// `probe` is set when the history was marked on this request and on the one before:
// { sysShare, histShare } of the prompt. A history that keeps being written but is
// rarely read back costs more than not caching it, so its marks then stop for a while.
function noteCacheResult(mem, usage, tag, probe) {
  if (!usage || usage.input_tokens === undefined) return; // no usage seen (client hung up)
  const g = mem.guard;
  const read = usage.cache_read_input_tokens || 0;
  if (probe) {
    const total = read + (usage.cache_creation_input_tokens || 0) + (usage.input_tokens || 0);
    mem.histLog.push(read >= total * (probe.sysShare + 0.3 * probe.histShare));
    if (mem.histLog.length > HIST_PROBE) mem.histLog.shift();
    const hits = mem.histLog.filter(Boolean).length;
    if (mem.histLog.length >= HIST_PROBE && hits < HIST_MIN_HITS) {
      const pause = Math.min(160, HIST_OFF_REQUESTS * 2 ** mem.histTrips);
      mem.histTrips++;
      mem.histOffUntil = mem.n + pause;
      mem.histLog = [];
      console.log(`[cache guard] history marks off for ${pause} messages (key=…${tag || '?'}): the history was read from the cache on ${hits} of the last ${HIST_PROBE} messages, which costs more than not caching it`);
    } else if (hits >= HIST_PROBE - 1) {
      mem.histTrips = 0;
    }
  }
  if (read > 0) { g.misses = 0; g.trips = 0; return; }
  g.misses++;
  if (g.misses < GUARD_MISSES) return;
  g.off = true;
  g.misses = 0;
  g.offCount = 0;
  g.cooldown = Math.min(GUARD_MAX_COOLDOWN, 4 ** g.trips); // stays off longer each time it trips without a hit in between
  g.trips++;
  console.log(`[cache guard] off after ${GUARD_MISSES} misses (key=…${tag || '?'}): no breakpoints until the prefix matches the previous request again`);
}

// Mutates body: may split the system text, move its changing part to the end,
// replace the history with the remembered one and add cache_control breakpoints.
// Returns a description for logging.
function applyCaching(body, keyHash, tag) {
  if (clientAlreadyCaches(body)) return { skipped: 'client already sets cache_control' };
  normaliseForCaching(body);

  const mem = getMemory(keyHash);
  mem.n++;
  const prev = mem.prev;
  const now = Date.now();
  const cc = cacheControl();
  const minChars = minCacheChars(body.model);
  const gapMs = prev ? now - prev.at : Infinity;

  const sysOk = Array.isArray(body.system) && body.system.every((b) => b && b.type === 'text' && typeof b.text === 'string');
  const sysText = sysOk ? body.system.map((b) => b.text).join('') : JSON.stringify(body.system || null);
  const sysBlocks = Array.isArray(body.system) ? body.system.length : 0;

  // The translator puts a placeholder user message in front of a history that
  // starts with the bot. It is not part of the chat, so leave it out of the comparisons.
  const incoming = Array.isArray(body.messages) ? body.messages : [];
  const real = isPlaceholder(incoming[0]) ? incoming.slice(1) : incoming;
  const infos = real.map(messageInfo);
  const inSigs = infos.map((i) => i.sig);
  const inChars = sumOf(infos.map((i) => i.chars));

  // 1. How much of the system text has proven stable.
  let sysSame = false;
  let common = 0;
  if (prev) {
    sysSame = prev.sysText === sysText;
    common = sysSame ? sysText.length : commonPrefixLen(prev.sysText, sysText);
    if (!sysSame && common < minChars) {
      // A different bot: nothing in common worth caching. Start over.
      mem.stableRaw = null; mem.hist = null; mem.learnedT = null;
      mem.lore = null; mem.loreDrops = []; mem.loreOffUntil = 0;
      mem.histLog = []; mem.histOffUntil = 0; mem.histTrips = 0;
    } else {
      mem.stableRaw = mem.stableRaw === null ? common : Math.min(mem.stableRaw, common);
    }
  }
  let stableLen = 0;
  if (sysOk && mem.stableRaw !== null) {
    stableLen = sysSame && mem.stableRaw >= sysText.length ? sysText.length : snapToBoundary(sysText, mem.stableRaw);
    if (stableLen < minChars) stableLen = 0;
  }
  // The part of the system text after the stable prefix: lorebook, memory, scenario.
  const volatile = stableLen > 0 ? sysText.slice(stableLen) : '';
  const toEnd = VOLATILE_PLACEMENT === 'end' && volatile.trim().length > 0;
  // 1b. Repeating lore: which cached stretches the frontend still sends.
  const loreMode = LORE_CACHE && CACHING && toEnd && Boolean(prev) && mem.n > mem.loreOffUntil;
  const loreBefore = prev && prev.lore ? prev.lore : ['', ''];
  let lore = loreMode ? mem.lore : null;
  let loreNote = '';
  let loreForced = false;
  let taken = lore ? coverLines(volatile, lore.core.concat(lore.extra)) : null;
  if (lore) {
    if (!taken.missingChars) lore.staleSince = 0;
    else if (!lore.staleSince) lore.staleSince = mem.n;
    for (const l of taken.missing) if (l.trim().length) lore.flaky.add(l);
    loreForced = taken.missingChars > 0
      && (mem.n - lore.staleSince >= LORE_STALE_MAX || taken.missingChars > LORE_STALE_SHARE * charsOf(lore.core.concat(lore.extra)));
    if (loreForced) {
      mem.loreDrops = mem.loreDrops.filter((n) => n > mem.n - LORE_DROP_WINDOW).concat(mem.n);
      loreNote = 'too much of it was no longer sent, so it was rebuilt';
      if (mem.loreDrops.length >= LORE_MAX_DROPS) {
        lore = mem.lore = null;
        taken = null;
        mem.loreDrops = [];
        mem.loreOffUntil = mem.n + LORE_OFF_REQUESTS;
        loreNote = `it was rebuilt ${LORE_MAX_DROPS} times in ${LORE_DROP_WINDOW} messages, so it is not cached for the next ${LORE_OFF_REQUESTS}`;
      }
    }
  }

  // 2. The history. It can be read from the cache when everything sent before it
  //    is unchanged: the whole system text, or (with the changing part moved to
  //    the end) just its stable prefix.
  const histMode = CACHING && Boolean(prev) && real.length > 0 && (sysSame || (VOLATILE_PLACEMENT === 'end' && stableLen > 0));
  const histOff = mem.n <= mem.histOffUntil;
  let hist = mem.hist;
  const rec = hist && real.length ? reconcileHistory(hist, real, infos) : null;
  if (!rec) hist = mem.hist = newHistory(real, infos);
  hist.cap = Math.max(hist.cap, inChars);
  // Nothing of the history is in the cache if the last request did not mark it
  // or the cache has expired, so it can be rearranged at no cost.
  let free = !rec || !prev.histMarked || gapMs >= TTL_MS;

  // 1c. Repeating lore: (re)build the blocks, on a turn where the history is
  //     written to the cache again anyway, or for the first time once there is
  //     enough of it to be worth that.
  if (loreMode && mem.n > mem.loreOffUntil) {
    const sentBefore = Boolean(lore) && blockText(lore.core) === loreBefore[0] && blockText(lore.extra) === loreBefore[1];
    const rewriting = free || loreForced || sumOf(hist.chars) > hist.cap || (Boolean(lore) && !sentBefore);
    if (rewriting || !lore) {
      const linesBefore = new Set(splitLines(prev.sysText));
      let next = null;
      if (lore) {
        // The core keeps only lines that were there on every request since it was built.
        const steady = lore.core.filter((l) => !lore.flaky.has(l));
        const cover = coverLines(volatile, steady);
        const core = cover.present(steady);
        const extra = cover.pieces.flatMap((piece) => repeatingLines(piece, linesBefore));
        // Once more started repeating later than was there from the start, make it one block.
        next = charsOf(extra) > charsOf(core) ? { core: core.concat(extra), extra: [], staleSince: 0, flaky: new Set() } : { core, extra, staleSince: 0, flaky: lore.flaky };
      } else {
        const core = repeatingLines(volatile, linesBefore);
        if (charsOf(core) >= (rewriting ? LORE_MIN_TOTAL : LORE_BUILD_MIN)) next = { core, extra: [], staleSince: 0, flaky: new Set() };
      }
      if (next && charsOf(next.core) + charsOf(next.extra) < LORE_MIN_TOTAL) next = null;
      if (next || lore) { lore = mem.lore = next; taken = lore ? coverLines(volatile, lore.core.concat(lore.extra)) : null; }
    }
  }
  const loreBlocks = lore ? [blockText(lore.core), blockText(lore.extra)] : ['', ''];
  const loreRest = lore ? joinPieces(taken.pieces) : volatile;
  const loreStale = lore ? taken.missingChars : 0;
  if (loreBlocks[0] !== loreBefore[0] || loreBlocks[1] !== loreBefore[1]) free = true;

  // A chat that fits is always sent from its first message. A start that moved
  // means the frontend is trimming.
  if (rec && rec.start !== 0) hist.trimming = true;
  let start = rec ? rec.start : 0;
  let reanchored = false;
  let historyStable = false;
  if (histMode && ANCHOR_DROP > 0) {
    const first = hist.sigs[0];
    if (free && start > 0) { // older messages the frontend still sends: take them back
      hist.msgs = real.slice(0, start).concat(hist.msgs);
      hist.sigs = inSigs.slice(0, start).concat(hist.sigs);
      hist.chars = infos.slice(0, start).map((i) => i.chars).concat(hist.chars);
      start = 0;
    }
    const total = sumOf(hist.chars);
    const keep = (1 - ANCHOR_DROP) * hist.cap;
    if (total > hist.cap) hist.trimming = true;
    if (hist.trimming && (total > hist.cap || (free && total > keep))) {
      const cut = pickCut(hist, keep);
      cutHistory(hist, cut);
      start += cut;
    }
    reanchored = Boolean(rec) && hist.sigs[0] !== first;
    historyStable = Boolean(rec) && rec.continues;
  } else {
    // No remembered history in use: follow the incoming list as it is.
    mem.hist = { ...newHistory(real, infos), cap: hist.cap, trimming: hist.trimming };
    hist = mem.hist;
    start = 0;
    historyStable = histMode && Boolean(rec) && rec.continues && rec.start === 0;
  }

  // 3. Guard: back on once this request's prefix matches the previous one, close
  //    enough in time for a cache entry to survive.
  const g = mem.guard;
  const prefixMatches = Boolean(prev) && ((stableLen > 0 && stableLen === prev.stableLen) || (sysSame && historyStable));
  if (g.off) {
    if (g.offCount >= g.cooldown && prefixMatches && gapMs < TTL_MS) {
      g.off = false; g.misses = 0;
      console.log(`[cache guard] back on (key=…${tag || '?'}): the prefix matches the previous request`);
    } else {
      g.offCount++;
    }
  }
  const active = CACHING && !g.off;

  // 4. Apply.
  const placed = [];
  let dropped = 0;
  let restored = 0;
  let moved = 0;
  let sentLore = ['', ''];
  let sentHistory = false;
  if (active) {
    if (histMode && ANCHOR_DROP > 0) {
      const sent = hist.msgs.slice();
      if (sent[0].role !== 'user') sent.unshift(placeholderMessage());
      body.messages = sent;
      sentHistory = true;
      dropped = Math.max(0, start);
      restored = Math.max(0, -start);
    }
    const msgs = body.messages;
    const last = msgs[msgs.length - 1];
    if (stableLen > 0 && markSystemPrefix(body, stableLen, cc)) {
      placed.push(stableLen === sysText.length ? 'system' : `system[first ${stableLen} chars]`);
      if (toEnd && isPlainUser(last)) {
        // Only the stable prefix stays in the system prompt; the rest goes in
        // front of the user's newest message, after the cached history.
        body.system = body.system.slice(0, body.system.findIndex((b) => b.cache_control) + 1);
        let rest = volatile;
        if (loreBlocks[0] || loreBlocks[1]) {
          loreBlocks.forEach((text, k) => {
            if (!text) return;
            body.system.push({ type: 'text', text, cache_control: cc });
            placed.push(`${k ? 'lore+' : 'lore'}[${text.length} chars]`);
          });
          sentLore = loreBlocks;
          rest = loreRest;
        }
        if (rest.trim().length) {
          msgs[msgs.length - 1] = { ...last, content: [volatileBlock(rest), ...last.content] };
          moved = rest.length;
        }
      }
    } else if (!sysOk && sysSame && markLast(body.system, cc)) {
      placed.push('system');
    }
  }
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const sentSigs = sentHistory ? [...(isPlaceholder(msgs[0]) ? [messageSig(msgs[0])] : []), ...hist.sigs] : incoming.map(messageSig);
  if (prev && histMode) {
    const detected = detectTrailing(prev.sentSigs, sentSigs);
    if (detected !== null) mem.learnedT = detected;
  }
  const t = mem.learnedT;
  let histMarked = false;
  if (active && historyStable && !histOff) {
    let budget = 4 - placed.length;
    const n = msgs.length;
    const lastMarkable = moved ? n - 2 : n - 1; // the message carrying the moved text changes every turn
    // A marked message is copied first: the remembered history must stay unmarked.
    const mark = (i) => {
      if (i < 0 || budget <= 0) return;
      const copy = { ...msgs[i], content: msgs[i].content.map((b) => ({ ...b })) };
      if (!markLast(copy.content, cc)) return;
      msgs[i] = copy; budget--; histMarked = true; placed.push(`msg[${i + 1}/${n}]`);
    };
    if (t !== null) {
      mark(Math.min(n - 1 - t, lastMarkable));
    } else {
      // Unknown layout yet: cover the last three messages so the real end of
      // history gets a cache write whichever one it is.
      for (let i = lastMarkable; i > lastMarkable - 3; i--) mark(i);
    }
  }

  // Why a marked request may still read nothing (shown in the usage line).
  let ifNoRead = '';
  if (placed.length) {
    if (!prev || !prev.marked) ifNoRead = 'first cache write, the next message should read it';
    else if (gapMs >= TTL_MS) ifNoRead = `${Math.round(gapMs / 60000)} min since the previous message, the ${CACHE_TTL} cache had expired${CACHE_TTL === '5m' ? ' (CACHE_TTL=1h keeps it for an hour)' : ''}`;
    else if (stableLen !== prev.stableLen) ifNoRead = 'the stable part of the system text changed length, so it was written again';
    else ifNoRead = 'unexpected, the prefix matched the previous request';
  }

  if (DEBUG_PREFIX) {
    let line = `system ${sysBlocks} block(s), ${sysText.length} chars | messages ${real.length}, ${inChars} chars`;
    if (!prev) {
      line += ' | first request since restart, nothing to compare yet';
    } else {
      if (sysSame) {
        line += ' | system: SAME as previous request';
      } else {
        const snip = (s) => JSON.stringify(s.slice(Math.max(0, common - 40), common + 80));
        line += ` | system: CHANGED at char ${common} of ${sysText.length} (was ${prev.sysText.length} chars) | was ${snip(prev.sysText)} | now ${snip(sysText)}`;
      }
      const shared = lcpLength(prev.inSigs, inSigs);
      line += ` | history: first ${shared} of ${real.length} messages match the previous request`;
      if (shared === 0 && real.length) line += rec && rec.start !== 0 ? ' (the start of the chat moved)' : ' (a different chat)';
    }
    line += ` | stable system: ${stableLen} chars`;
    if (volatile.length) {
      line += ` | changing system text: ${volatile.length} chars, ${moved ? 'moved to the end' : 'left in the system prompt'}`;
      if (prev) {
        // How much of it repeats from one turn to the next.
        const before = new Set(splitLines(prev.sysText));
        const repeated = sumOf(splitLines(volatile).map((l) => (before.has(l) ? l.length : 0)));
        line += ` (${Math.round((100 * repeated) / volatile.length)}% of it in lines also sent last turn)`;
      }
      const loreLen = sentLore[0].length + sentLore[1].length;
      if (loreLen) {
        const changed = sentLore[0] !== loreBefore[0] || sentLore[1] !== loreBefore[1];
        line += ` | repeating lore: ${loreLen} chars cached in the system prompt${changed ? (loreBefore[0] || loreBefore[1] ? ' (rebuilt this turn)' : ' (new)') : ''}${loreStale ? `, ${loreStale} chars of it no longer sent by the frontend` : ''}`;
      } else if (!LORE_CACHE) line += ' | repeating lore: LORE_CACHE=off';
      else if (toEnd && mem.n <= mem.loreOffUntil) line += ' | repeating lore: paused';
      else if (toEnd) line += ' | repeating lore: none found yet';
      if (loreNote) line += ` (${loreNote})`;
    }
    line += ` | placement: ${VOLATILE_PLACEMENT}`;
    line += ` | anchor index ${start}, dropped ${dropped} of ${real.length} messages${restored ? `, ${restored} older kept from earlier turns` : ''}, re-anchored: ${reanchored ? 'yes' : 'no'}`;
    if (!CACHING) line += ' | CACHE=off';
    else if (g.off) line += ' | cache guard: off';
    else if (prev && !histMode) line += ' | history not cached this turn (system text changed)';
    else if (histOff) line += ' | history not cached this turn (history marks are paused)';
    else if (prev && !historyStable) line += ' | history not cached this turn (not yet seen unchanged)';
    console.log(`[prefix key=…${tag || '?'}] ${line}`);
    // The outline of the incoming chat, without any of its text: role, length and
    // a short fingerprint of the first and last messages, and how the list lines
    // up with the history the proxy remembers.
    const shape = (m, i) => `${m.role === 'assistant' ? 'a' : 'u'}${infos[i].chars}#${infos[i].sig.slice(0, 4)}`;
    const headN = Math.min(4, real.length);
    const tailN = Math.min(3, real.length - headN);
    let outline = real.slice(0, headN).map(shape).join(' ');
    if (tailN > 0) outline += ` … ${real.slice(-tailN).map((m, k) => shape(m, real.length - tailN + k)).join(' ')}`;
    const fit = !prev ? 'nothing remembered yet' : rec ? `lines up with the remembered history at ${rec.start}${rec.head ? `, its first ${rec.head} differ` : ''}${rec.continues ? '' : ', an earlier message changed'}` : 'does not line up with the remembered history';
    console.log(`[shape key=…${tag || '?'}] ${real.length} messages: ${outline} | ${fit} | sending ${hist.msgs.length}`);
  }

  // Share of the sent prompt that is the marked system prefix, to split the
  // cache read into system and history in the usage line.
  const sentChars = sysText.length + sumOf(msgs.map((m) => JSON.stringify((m && m.content) || null).length)) - moved;
  const sysShare = placed.length && stableLen > 0 && sentChars > 0 ? (stableLen + sentLore[0].length + sentLore[1].length) / sentChars : 0;
  const histShare = sentChars > 0 ? Math.max(0, sentChars - sysText.length - (infos.length ? infos[infos.length - 1].chars : 0)) / sentChars : 0;
  // Judge the history marks on requests where a read was possible at all.
  const probe = histMarked && prev && prev.histMarked && gapMs < TTL_MS ? { sysShare, histShare } : null;

  mem.prev = { sysText, sysBlocks, inSigs, sentSigs, at: now, stableLen, lore: sentLore[0] || sentLore[1] ? sentLore : null, marked: placed.length > 0, histMarked };

  if (!CACHING) return { skipped: 'caching switched off (CACHE=off)' };
  if (g.off) return { skipped: 'cache guard is off, no breakpoints' };
  return {
    placed, trailing: t === null ? 'unknown' : t, ttl: CACHE_TTL,
    stableLen, anchorIndex: start, dropped, restored, reanchored, moved, sysShare, ifNoRead,
    placement: VOLATILE_PLACEMENT, lore: sentLore[0].length + sentLore[1].length,
    done: placed.length ? (usage) => noteCacheResult(mem, usage, tag, probe) : null,
  };
}

// ----------------------------------------------------------------------------
// Usage accounting / savings estimate
// ----------------------------------------------------------------------------
// USD per million input tokens and cache-read multiplier, by model-id fragment.
// (From platform.claude.com pricing, Oct 2026. Only used for the log estimate.)
const PRICE_TABLE = [
  ['fable-5-1', 10, 0.025], ['mythos-5-1', 10, 0.025],
  ['opus-5-5', 4, 0.05], ['sonnet-5-5', 2, 0.05],
  ['haiku-5-5', 0.10, 0.1],
  ['fable-5', 10, 0.1], ['mythos-5', 10, 0.1], ['opus-5', 5, 0.1], ['sonnet-5', 2, 0.1],
  ['opus-4-8', 5, 0.1], ['opus-4-7', 5, 0.1], ['opus-4-6', 5, 0.1], ['opus-4-5', 5, 0.1],
  ['opus-4-1', 15, 0.1], ['opus-4', 15, 0.1],
  ['sonnet-4-6', 3, 0.1], ['sonnet-4-5', 3, 0.1], ['sonnet-4', 3, 0.1],
  ['haiku-4-5', 1, 0.1], ['haiku-3-5', 0.8, 0.1], ['3-5-haiku', 0.8, 0.1],
  ['opus', 5, 0.1], ['sonnet', 3, 0.1], ['haiku', 1, 0.1],
];

function priceFor(model) {
  const m = String(model || '').toLowerCase();
  for (const [frag, base, readMult] of PRICE_TABLE) if (m.includes(frag)) return { base, readMult };
  return null;
}

const totals = { requests: 0, cacheRead: 0, cacheWrite: 0, uncached: 0, output: 0, savedUsd: 0, startedAt: new Date().toISOString() };

function recordUsage(model, usage, tag, cacheInfo) {
  if (!usage) return;
  if (cacheInfo && cacheInfo.done) cacheInfo.done(usage);
  const read = usage.cache_read_input_tokens || 0;
  const write = usage.cache_creation_input_tokens || 0;
  const fresh = usage.input_tokens || 0;
  const out = usage.output_tokens || 0;
  const totalIn = read + write + fresh;
  totals.requests++;
  totals.cacheRead += read;
  totals.cacheWrite += write;
  totals.uncached += fresh;
  totals.output += out;

  let savedTxt = '';
  const p = priceFor(model);
  if (p) {
    const writeMult = CACHE_TTL === '1h' ? 2 : 1.25;
    const withoutCache = (totalIn * p.base) / 1e6;
    const withCache = ((fresh + read * p.readMult + write * writeMult) * p.base) / 1e6;
    const saved = withoutCache - withCache;
    totals.savedUsd += saved;
    savedTxt = ` | this turn: $${withCache.toFixed(4)} instead of $${withoutCache.toFixed(4)} | saved so far ≈ $${totals.savedUsd.toFixed(2)}`;
  }
  if (LOG_REQUESTS) {
    const pct = totalIn ? Math.round((100 * read) / totalIn) : 0;
    let bp = '';
    if (cacheInfo && cacheInfo.skipped) bp = ` | ${cacheInfo.skipped}`;
    else if (cacheInfo && cacheInfo.placed) {
      bp = cacheInfo.placed.length
        ? ` | breakpoints: ${cacheInfo.placed.join(', ')} (trailing=${cacheInfo.trailing})`
        : ' | breakpoints: none (nothing has proven stable yet)';
      if (read && cacheInfo.sysShare) {
        const sysRead = cacheInfo.placed.some((p) => p.startsWith('msg[')) ? Math.min(read, Math.round(totalIn * cacheInfo.sysShare)) : read;
        bp += ` | cache read ≈ ${sysRead} system + ${read - sysRead} history`;
      }
      if (cacheInfo.lore) bp += ` | repeating lore: ${cacheInfo.lore} chars cached`;
      if (cacheInfo.moved) bp += ` | placement=end: ${cacheInfo.moved} chars of changing system text sent after the history`;
      if (cacheInfo.dropped || cacheInfo.restored || cacheInfo.reanchored) bp += ` | history: ${cacheInfo.dropped} older dropped${cacheInfo.restored ? `, ${cacheInfo.restored} kept from earlier turns` : ''}${cacheInfo.reanchored ? ' (re-anchored)' : ''}`;
      if (cacheInfo.placed.length && !read && cacheInfo.ifNoRead) bp += ` | no cache read: ${cacheInfo.ifNoRead}`;
    }
    const cp = cacheInfo && cacheInfo.compat ? ` | compat: ${cacheInfo.compat.join(', ')}` : '';
    console.log(`[usage key=…${tag}] ${model} | input ${totalIn} = cached ${read} (${pct}%) + newly-cached ${write} + uncached ${fresh} | output ${out}${savedTxt}${bp}${cp}`);
  }
}

// Parse Anthropic SSE lines incrementally to pick out usage.
function makeSseUsageTracker(onEvent) {
  let buffer = '';
  const usage = {};
  let model = null;
  return {
    feed(chunk) {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        let evt;
        try { evt = JSON.parse(line.slice(5).trim()); } catch { continue; }
        if (evt.type === 'message_start' && evt.message) {
          model = evt.message.model || model;
          Object.assign(usage, evt.message.usage || {});
        } else if (evt.type === 'message_delta' && evt.usage) {
          Object.assign(usage, evt.usage);
        }
        if (onEvent) onEvent(evt);
      }
    },
    result() { return { usage, model }; },
  };
}

// ----------------------------------------------------------------------------
// Upstream call
// ----------------------------------------------------------------------------
async function callAnthropic(path, body, key, req, signal, method = 'POST') {
  const headers = {
    'x-api-key': key,
    'anthropic-version': (req.headers['anthropic-version'] || ANTHROPIC_VERSION).toString(),
    'accept': body && body.stream ? 'text/event-stream' : 'application/json',
  };
  if (body) headers['content-type'] = 'application/json';
  if (req.headers['anthropic-beta']) headers['anthropic-beta'] = req.headers['anthropic-beta'].toString();
  return fetch(UPSTREAM + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
}

function abortOnClientClose(res) {
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableFinished) ac.abort(); });
  return ac;
}

// Turn an upstream error body into a message a JanitorAI user can act on.
function explainUpstreamError(status, text, auth) {
  let msg = text;
  let type;
  try { const j = JSON.parse(text); msg = (j.error && j.error.message) || text; type = j.error && j.error.type; } catch { /* keep text */ }
  msg = String(msg).slice(0, 600);
  if (status === 401) {
    msg += auth.via === 'PROXY_KEY'
      ? ' — Anthropic rejected the ANTHROPIC_API_KEY stored on Render. Check it in the Environment tab.'
      : ' — Anthropic rejected the key you entered in JanitorAI.';
  } else if (status === 404 && /model/i.test(msg)) {
    msg += ' — Check the Model name in JanitorAI (for example claude-sonnet-5-5, claude-opus-5-5, claude-haiku-5-5).';
  } else if (status === 400 && /prefill|end with a user|final message|last message.*assistant/i.test(msg)) {
    msg += ' — This model does not accept a chat that ends with an assistant message. Send a normal message instead of continuing the bot\'s last reply.';
  } else if (status === 429 || status === 529) {
    msg += ' — Rate limited / overloaded. Wait a moment and try again.';
  } else if (status === 400 && /credit|billing|balance/i.test(msg)) {
    msg += ' — Top up your Anthropic account at console.anthropic.com.';
  }
  return { msg, type };
}

// ----------------------------------------------------------------------------
// Native Anthropic endpoint: POST /v1/messages
// ----------------------------------------------------------------------------
async function handleNativeMessages(req, res, body, auth) {
  if (body.model) body.model = normaliseModel(body.model);
  const compat = applyModelCompat(body);
  const cacheInfo = applyCaching(body, sha1(auth.key), auth.tag);
  if (compat.length) cacheInfo.compat = compat;
  const ac = abortOnClientClose(res);
  let upstream;
  try {
    upstream = await postWithCompat(body, auth, req, ac.signal);
  } catch (e) {
    if (ac.signal.aborted) return;
    return sendError(req, res, 502, `Could not reach Anthropic: ${e.message}`, 'anthropic');
  }

  const headers = { ...corsHeaders(req) };
  const ct = upstream.headers.get('content-type');
  if (ct) headers['Content-Type'] = ct;
  const rid = upstream.headers.get('request-id');
  if (rid) headers['request-id'] = rid;

  if (!upstream.ok || !body.stream) {
    const text = await upstream.text();
    headers['Content-Length'] = Buffer.byteLength(text);
    res.writeHead(upstream.status, headers);
    res.end(text);
    if (upstream.ok) {
      try { const j = JSON.parse(text); recordUsage(j.model || body.model, j.usage, auth.tag, cacheInfo); } catch { /* ignore */ }
    } else if (LOG_REQUESTS) {
      console.log(`[upstream ${upstream.status} key=…${auth.tag}] ${text.slice(0, 300)}`);
    }
    return;
  }

  headers['Cache-Control'] = 'no-cache';
  headers['X-Accel-Buffering'] = 'no';
  res.writeHead(upstream.status, headers);
  res.flushHeaders();
  const tracker = makeSseUsageTracker();
  const decoder = new TextDecoder();
  try {
    for await (const chunk of upstream.body) {
      res.write(chunk);
      tracker.feed(decoder.decode(chunk, { stream: true }));
    }
  } catch (e) {
    if (!ac.signal.aborted && LOG_REQUESTS) console.log(`[stream error key=…${auth.tag}] ${e.message}`);
  }
  res.end();
  const r = tracker.result();
  recordUsage(r.model || body.model, r.usage, auth.tag, cacheInfo);
}

// ----------------------------------------------------------------------------
// OpenAI-compatible endpoint: POST /v1/chat/completions (what JanitorAI sends)
// ----------------------------------------------------------------------------
function dataUrlToImageSource(url) {
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(url || '');
  if (m) return { type: 'base64', media_type: m[1], data: m[2] };
  if (/^https?:\/\//i.test(url || '')) return { type: 'url', url };
  return null;
}

function openaiContentToBlocks(content) {
  if (typeof content === 'string') {
    return content.trim().length ? [{ type: 'text', text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string' && part.text.trim().length) {
      out.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url && part.image_url.url;
      const source = dataUrlToImageSource(url);
      if (source) out.push({ type: 'image', source });
    }
  }
  return out;
}

function openaiToAnthropic(oa) {
  const out = {};
  out.model = normaliseModel(oa.model);
  const mt = Number(oa.max_tokens ?? oa.max_completion_tokens);
  out.max_tokens = Number.isFinite(mt) && mt > 0 ? Math.floor(mt) : DEFAULT_MAX_TOKENS;
  out.stream = Boolean(oa.stream);
  // Anthropic rejects temperature+top_p together on newer models; prefer temperature.
  if (oa.temperature !== undefined && oa.temperature !== null && Number.isFinite(Number(oa.temperature))) {
    out.temperature = clamp(Number(oa.temperature), 0, 1);
  } else if (oa.top_p !== undefined && oa.top_p !== null && Number.isFinite(Number(oa.top_p))) {
    out.top_p = clamp(Number(oa.top_p), 0, 1);
  }
  if (oa.top_k !== undefined && Number.isFinite(Number(oa.top_k)) && Number(oa.top_k) > 0) out.top_k = Math.floor(Number(oa.top_k));
  if (oa.stop) {
    const stops = (Array.isArray(oa.stop) ? oa.stop : [oa.stop]).filter((s) => typeof s === 'string' && s.length);
    if (stops.length) out.stop_sequences = stops.slice(0, 8);
  }
  if (oa.thinking && typeof oa.thinking === 'object') out.thinking = oa.thinking; // pass through if a client sends Anthropic-style thinking
  if (oa.metadata && typeof oa.metadata === 'object' && typeof oa.metadata.user_id === 'string') out.metadata = { user_id: oa.metadata.user_id };

  const system = [];
  const messages = [];
  let seenChat = false;
  for (const m of Array.isArray(oa.messages) ? oa.messages : []) {
    if (!m || typeof m !== 'object') continue;
    const role = m.role;
    const blocks = openaiContentToBlocks(m.content);
    if (!blocks.length) continue;
    if (role === 'system' || role === 'developer') {
      if (!seenChat) { system.push(...blocks.filter((b) => b.type === 'text')); continue; }
      messages.push({ role: 'user', content: blocks }); // mid-chat system note -> user turn
      continue;
    }
    if (role === 'user' || role === 'assistant') {
      seenChat = true;
      messages.push({ role, content: blocks });
    }
    // 'tool' / function roles are not used by chat frontends; ignored.
  }
  if (!messages.length) messages.push(placeholderMessage());
  if (messages[0].role === 'assistant') messages.unshift(placeholderMessage());
  // A final assistant message (prefill) must not end with whitespace.
  const last = messages[messages.length - 1];
  if (last.role === 'assistant') {
    for (let i = last.content.length - 1; i >= 0; i--) {
      const b = last.content[i];
      if (b.type === 'text') { b.text = b.text.replace(/\s+$/, ''); if (!b.text.length) last.content.splice(i, 1); break; }
    }
    if (!last.content.length) messages.pop();
  }
  if (system.length) out.system = system;
  out.messages = messages;
  return out;
}

// Shown instead of a blank chat bubble when the model returned no text.
function emptyReplyNote(stopReason) {
  if (stopReason === 'refusal') return '[The model declined to respond to this message.]';
  if (stopReason === 'max_tokens') return '[The reply hit the max-tokens limit before any text was produced. Raise "Max tokens" in JanitorAI\'s generation settings.]';
  return '[The model returned an empty reply. Try again.]';
}

function mapStopReason(r) {
  switch (r) {
    case 'max_tokens': return 'length';
    case 'end_turn': case 'stop_sequence': case 'pause_turn': return 'stop';
    case 'tool_use': return 'tool_calls';
    case 'refusal': return 'content_filter';
    default: return r ? 'stop' : null;
  }
}

function openaiUsage(u) {
  u = u || {};
  const read = u.cache_read_input_tokens || 0;
  const write = u.cache_creation_input_tokens || 0;
  const prompt = (u.input_tokens || 0) + read + write;
  const completion = u.output_tokens || 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: read, cache_creation_tokens: write },
  };
}

// JanitorAI's "Test" button sends exactly one user message saying "Just say TEST".
function isJanitorTest(oa) {
  const msgs = oa && oa.messages;
  if (!Array.isArray(msgs) || msgs.length !== 1) return false;
  const m = msgs[0];
  return Boolean(m && m.role === 'user' && typeof m.content === 'string' && /^\s*just say test\s*$/i.test(m.content));
}

// Send a complete OpenAI-format reply (non-stream or as a one-chunk stream).
function sendOpenAIText(req, res, { id, model, text, stream, finish = 'stop', usage }) {
  const created = nowSec();
  if (!stream) {
    return sendJson(req, res, 200, {
      id, object: 'chat.completion', created, model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: finish }],
      usage: openaiUsage(usage),
    });
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', ...corsHeaders(req) });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: openaiUsage(usage) })}\n\n`);
  res.end('data: [DONE]\n\n');
}

async function handleJanitorTest(req, res, oaBody, auth) {
  const body = openaiToAnthropic(oaBody);
  if (!body.model) return sendError(req, res, 400, 'No model name. Put a Claude model id (e.g. claude-sonnet-5-5) in the Model field.', 'test');
  body.stream = false;
  body.max_tokens = 64;
  applyModelCompat(body);
  const ac = abortOnClientClose(res);
  let upstream;
  try {
    upstream = await postWithCompat(body, auth, req, ac.signal);
  } catch (e) {
    if (ac.signal.aborted) return;
    return sendError(req, res, 502, `Could not reach Anthropic: ${e.message}`, 'test');
  }
  const text = await upstream.text();
  if (!upstream.ok) {
    const { msg } = explainUpstreamError(upstream.status, text, auth);
    if (LOG_REQUESTS) console.log(`[test FAILED ${upstream.status} key=…${auth.tag}] model=${body.model} ${msg.slice(0, 300)}`);
    return sendError(req, res, upstream.status, msg, 'test');
  }
  let msg = {};
  try { msg = JSON.parse(text); } catch { /* ignore */ }
  if (LOG_REQUESTS) console.log(`[test OK key=…${auth.tag} via ${auth.via}] model=${msg.model || body.model} | cache TTL ${CACHE_TTL}`);
  // Always answer exactly "TEST" so JanitorAI reports the configuration as working.
  sendOpenAIText(req, res, { id: msg.id || `chatcmpl-${crypto.randomUUID()}`, model: msg.model || body.model, text: 'TEST', stream: Boolean(oaBody.stream), usage: msg.usage });
}

async function handleChatCompletions(req, res, oaBody, auth) {
  if (isJanitorTest(oaBody)) return handleJanitorTest(req, res, oaBody, auth);

  let body;
  try { body = openaiToAnthropic(oaBody); } catch (e) {
    return sendError(req, res, 400, `Could not translate request: ${e.message}`, 'openai');
  }
  if (!body.model) return sendError(req, res, 400, 'Missing "model". Put a Claude model id (e.g. claude-sonnet-5-5) in the Model field.', 'openai');

  const compat = applyModelCompat(body);
  const cacheInfo = applyCaching(body, sha1(auth.key), auth.tag);
  if (compat.length) cacheInfo.compat = compat;
  const ac = abortOnClientClose(res);
  let upstream;
  try {
    upstream = await postWithCompat(body, auth, req, ac.signal);
  } catch (e) {
    if (ac.signal.aborted) return;
    return sendError(req, res, 502, `Could not reach Anthropic: ${e.message}`, 'openai');
  }

  if (!upstream.ok) {
    const text = await upstream.text();
    const { msg, type } = explainUpstreamError(upstream.status, text, auth);
    if (LOG_REQUESTS) console.log(`[upstream ${upstream.status} key=…${auth.tag}] ${msg.slice(0, 300)}`);
    return sendError(req, res, upstream.status, msg, 'openai', type);
  }

  const created = nowSec();

  if (!body.stream) {
    let msg;
    try { msg = JSON.parse(await upstream.text()); } catch (e) {
      return sendError(req, res, 502, 'Bad JSON from Anthropic', 'openai');
    }
    let text = (msg.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    if (!text) text = emptyReplyNote(msg.stop_reason);
    recordUsage(msg.model || body.model, msg.usage, auth.tag, cacheInfo);
    return sendJson(req, res, 200, {
      id: msg.id || `chatcmpl-${crypto.randomUUID()}`,
      object: 'chat.completion',
      created,
      model: msg.model || body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: mapStopReason(msg.stop_reason) || 'stop' }],
      usage: openaiUsage(msg.usage),
    });
  }

  // Streaming: translate Anthropic SSE -> OpenAI chat.completion.chunk SSE
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...corsHeaders(req),
  });
  res.flushHeaders();

  let id = `chatcmpl-${crypto.randomUUID()}`;
  let model = body.model;
  let finish = null;
  let stopReason = null;
  let sentRole = false;
  let sentText = false;
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  const chunk = (delta, finish_reason = null, extra = {}) => ({
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta, finish_reason }], ...extra,
  });

  const tracker = makeSseUsageTracker((evt) => {
    switch (evt.type) {
      case 'message_start':
        if (evt.message) { id = evt.message.id || id; model = evt.message.model || model; }
        if (!sentRole) { sentRole = true; send(chunk({ role: 'assistant', content: '' })); }
        break;
      case 'content_block_delta':
        if (evt.delta && evt.delta.type === 'text_delta' && evt.delta.text) {
          if (!sentRole) { sentRole = true; send(chunk({ role: 'assistant', content: '' })); }
          sentText = true;
          send(chunk({ content: evt.delta.text }));
        }
        break;
      case 'message_delta':
        if (evt.delta && evt.delta.stop_reason) { stopReason = evt.delta.stop_reason; finish = mapStopReason(stopReason); }
        break;
      case 'error':
        send({ error: evt.error || { message: 'stream error', type: 'api_error' } });
        break;
      default:
        break;
    }
  });

  const decoder = new TextDecoder();
  try {
    for await (const c of upstream.body) tracker.feed(decoder.decode(c, { stream: true }));
  } catch (e) {
    if (!ac.signal.aborted && LOG_REQUESTS) console.log(`[stream error key=…${auth.tag}] ${e.message}`);
  }
  const r = tracker.result();
  if (!res.writableEnded && !ac.signal.aborted) {
    if (!sentText) send(chunk({ role: sentRole ? undefined : 'assistant', content: emptyReplyNote(stopReason) }));
    send(chunk({}, finish || 'stop', { usage: openaiUsage(r.usage) }));
    res.write('data: [DONE]\n\n');
  }
  res.end();
  recordUsage(r.model || body.model, r.usage, auth.tag, cacheInfo);
}

// ----------------------------------------------------------------------------
// GET /v1/models passthrough, landing page, health, stats
// ----------------------------------------------------------------------------
async function handleModels(req, res, auth) {
  const ac = abortOnClientClose(res);
  try {
    const upstream = await callAnthropic('/v1/models?limit=100', null, auth.key, req, ac.signal, 'GET');
    const text = await upstream.text();
    res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') || 'application/json', ...corsHeaders(req) });
    res.end(text);
  } catch (e) {
    if (!ac.signal.aborted) sendError(req, res, 502, `Could not reach Anthropic: ${e.message}`, 'openai');
  }
}

function healthJson() {
  const totalIn = totals.cacheRead + totals.cacheWrite + totals.uncached;
  return {
    ok: true,
    version: VERSION,
    mode: SERVER_KEY_USABLE ? 'server-key (PROXY_KEY)' : 'bring-your-own-key',
    cacheTtl: CACHE_TTL,
    caching: CACHING ? 'on' : 'off',
    anchorDrop: ANCHOR_DROP,
    volatilePlacement: VOLATILE_PLACEMENT,
    loreCache: LORE_CACHE,
    effort: EFFORT || 'model default',
    warnings: CONFIG_WARNINGS,
    uptimeSec: Math.floor(process.uptime()),
    requests: totals.requests,
    cachedInputPct: totalIn ? Math.round((100 * totals.cacheRead) / totalIn) : 0,
    estimatedSavingsUsd: Math.round(totals.savedUsd * 100) / 100,
    admin: PROXY_ADMIN || undefined,
  };
}

function landingPage(req, res) {
  const base = publicUrl(req);
  const h = healthJson();
  const apiKeyField = SERVER_KEY_USABLE
    ? 'the <b>PROXY_KEY</b> password you set on Render'
    : 'your <b>Anthropic API key</b> (starts with <code>sk-ant-</code>)';
  const warn = CONFIG_WARNINGS.length
    ? `<div class="warn"><b>Configuration needs attention</b><ul>${CONFIG_WARNINGS.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul></div>`
    : '';
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Claude caching proxy</title>
<style>
  :root{color-scheme:light dark}
  body{font:16px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:720px;margin:32px auto;padding:0 16px;color:#1d1d1f;background:#fff}
  @media (prefers-color-scheme:dark){body{color:#e6e6e6;background:#111} code,pre{background:#222!important} .box{border-color:#333!important} .warn{background:#3a2a00!important;border-color:#8a6500!important}}
  h1{font-size:1.5rem;margin:0 0 4px} h2{font-size:1.1rem;margin:28px 0 8px}
  .ok{color:#1a7f37;font-weight:600} .muted{opacity:.7}
  code{background:#f2f2f4;padding:2px 6px;border-radius:5px;font-size:.95em;word-break:break-all}
  .box{border:1px solid #ddd;border-radius:10px;padding:14px 16px;margin:12px 0}
  table{border-collapse:collapse;width:100%} td{padding:7px 4px;vertical-align:top;border-top:1px solid #eee} td:first-child{white-space:nowrap;width:9em;opacity:.75}
  .warn{background:#fff6d6;border:1px solid #e8c547;border-radius:10px;padding:12px 16px;margin:12px 0}
  ol li{margin:6px 0}
  button{font:inherit;padding:2px 8px;border-radius:6px;border:1px solid #bbb;background:transparent;cursor:pointer;margin-left:6px}
</style></head><body>
<h1>Claude caching proxy <span class="ok">● running</span></h1>
<p class="muted">Prompt caching for JanitorAI → Anthropic. Mode: <b>${escapeHtml(h.mode)}</b> · cache TTL <b>${CACHE_TTL}</b> · thinking effort <b>${escapeHtml(h.effort)}</b> · v${escapeHtml(VERSION)}${PROXY_ADMIN ? ` · hosted by ${escapeHtml(PROXY_ADMIN)}` : ''}</p>
${warn}
<h2>Set up JanitorAI</h2>
<div class="box">
<ol>
  <li>Open any chat → top-right menu → <b>API Settings</b> → <b>Proxy</b> → <b>Add Configuration</b>.</li>
  <li>Fill in the fields below, then press <b>Save</b> (twice helps) and <b>Save Settings</b>.</li>
  <li>Reload the JanitorAI page, make the configuration <b>Active</b>, then press <b>Test</b>. You should see <i>“Valid API Key. Configuration works!”</i>.</li>
</ol>
<table>
  <tr><td>Model</td><td><code>claude-sonnet-5-5</code> &nbsp;<span class="muted">or</span>&nbsp; <code>claude-opus-5-5</code> &nbsp;<span class="muted">or</span>&nbsp; <code>claude-haiku-5-5</code></td></tr>
  <tr><td>Proxy URL</td><td><code id="u">${escapeHtml(base)}/v1/chat/completions</code><button onclick="navigator.clipboard.writeText(document.getElementById('u').textContent)">copy</button></td></tr>
  <tr><td>API key</td><td>${apiKeyField}</td></tr>
</table>
<p class="muted" style="margin:10px 0 0">Keep <b>Streaming</b> on. If JanitorAI offers a separate Claude/Anthropic-format option, use <code>${escapeHtml(base)}/v1/messages</code> instead.</p>
</div>
<h2>Is it saving money?</h2>
<p>Every message prints a line in the Render <b>Logs</b> tab like <code>input 9342 = cached 9000 (96%) + …</code>. From the third message after a restart, most of the input should be <i>cached</i>.
Since this instance started: <b>${h.requests}</b> requests, <b>${h.cachedInputPct}%</b> of input tokens served from cache, estimated savings <b>$${h.estimatedSavingsUsd.toFixed(2)}</b>. <a href="/stats">JSON</a></p>
<p class="muted">Caching only kicks in once the prompt is above the model's minimum (512 tokens on the 5.x models); a tiny character card won't cache, but then there was little to save. Keep replying within ${CACHE_TTL === '1h' ? 'an hour' : '5 minutes'} to keep the cache warm.</p>
</body></html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...corsHeaders(req) });
  res.end(html);
}

// ----------------------------------------------------------------------------
// Router
// ----------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';

  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(req));
      return res.end();
    }
    if (path === '/health' || path === '/healthz') return sendJson(req, res, 200, healthJson());
    if (path === '/stats') return sendJson(req, res, 200, { ...totals, cacheTtl: CACHE_TTL, mode: healthJson().mode, warnings: CONFIG_WARNINGS });
    if (path === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
      if (req.method === 'HEAD') { res.writeHead(200, corsHeaders(req)); return res.end(); }
      return landingPage(req, res);
    }

    const isCountTokens = /\/messages\/count_tokens$/.test(path);
    const isModels = /\/models$/.test(path);
    // Anthropic-native if the path says so or the client speaks Anthropic headers; otherwise OpenAI format.
    const isNative = !isCountTokens && (/\/messages$/.test(path) || (path === '/' && Boolean(req.headers['anthropic-version'])));
    const isChat = !isNative && !isModels && !isCountTokens && (path === '/' || /\/chat\/completions$/.test(path) || /\/completions$/.test(path));
    const fmt = isNative || isCountTokens ? 'anthropic' : 'openai';

    if (!isChat && !isNative && !isModels && !isCountTokens) {
      return sendError(req, res, 404, `Unknown path ${path}. Use ${publicUrl(req)}/v1/chat/completions (OpenAI format) or ${publicUrl(req)}/v1/messages (Anthropic format).`, 'openai');
    }

    if (isModels) {
      if (req.method !== 'GET') return sendError(req, res, 405, 'Use GET for /v1/models', 'openai');
      const auth = resolveUpstreamKey(req);
      if (auth.error) return sendError(req, res, 401, auth.error, 'openai');
      return handleModels(req, res, auth);
    }
    if (req.method !== 'POST') {
      return sendError(req, res, 405, `The proxy is up. This endpoint expects POST requests (got ${req.method}); JanitorAI will send them. Visit ${publicUrl(req)}/ for setup instructions.`, fmt);
    }

    let raw;
    try { raw = await readBody(req); } catch (e) { return sendError(req, res, 413, e.message, fmt); }
    let json;
    try { json = JSON.parse(raw); } catch { return sendError(req, res, 400, 'Request body is not valid JSON', fmt); }
    if (!json || typeof json !== 'object' || Array.isArray(json)) return sendError(req, res, 400, 'Request body must be a JSON object', fmt);

    const testReq = isChat && isJanitorTest(json);
    const auth = resolveUpstreamKey(req);
    if (auth.error) {
      if (LOG_REQUESTS) console.log(`[auth rejected] ${auth.error}`);
      return sendError(req, res, 401, auth.error, testReq ? 'test' : fmt);
    }

    if (isCountTokens) {
      const up = await callAnthropic('/v1/messages/count_tokens', json, auth.key, req, abortOnClientClose(res).signal);
      const text = await up.text();
      res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') || 'application/json', ...corsHeaders(req) });
      return res.end(text);
    }
    if (isChat) return await handleChatCompletions(req, res, json, auth);
    return await handleNativeMessages(req, res, json, auth);
  } catch (e) {
    console.error('[proxy error]', e && e.stack || e);
    if (!res.headersSent) sendError(req, res, 500, 'Proxy error: ' + (e && e.message), 'openai');
    else res.end();
  }
});

server.requestTimeout = 0;   // long chats can take a while to upload
server.headersTimeout = 120000;
server.keepAliveTimeout = 65000;

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Claude caching proxy v${VERSION} listening on :${PORT}`);
    console.log(`  upstream : ${UPSTREAM}`);
    console.log(`  mode     : ${SERVER_KEY_USABLE ? 'server-key — clients send PROXY_KEY, Anthropic key stays on the server' : 'bring-your-own-key — clients send their own sk-ant- key'}`);
    console.log(`  cache TTL: ${CACHE_TTL}`);
    console.log(`  caching  : ${CACHING ? 'on' : 'OFF (CACHE=off)'} | anchor drop: ${ANCHOR_DROP} | changing system text: ${VOLATILE_PLACEMENT === 'end' ? 'moved to the end (VOLATILE_PLACEMENT=end)' : 'left in place (VOLATILE_PLACEMENT=system)'} | repeating lore: ${LORE_CACHE && VOLATILE_PLACEMENT === 'end' ? 'cached' : 'not cached'} | effort: ${EFFORT || 'model default'} | thinking headroom: ${THINKING_HEADROOM} | prefix diagnostics: ${DEBUG_PREFIX ? 'on' : 'off'}`);
    for (const w of CONFIG_WARNINGS) console.log(`  WARNING  : ${w}`);
  });
}

module.exports = { server, applyCaching, noteCacheResult, openaiToAnthropic, detectTrailing, normaliseModel, isJanitorTest, memory }; // for tests
