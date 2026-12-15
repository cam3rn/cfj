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
const THINKING_HEADROOM = Math.max(0, parseInt(env('THINKING_HEADROOM', '4096'), 10) || 0);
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
// On Render's free plan the instance is stopped after 15 minutes without a request,
// and what the proxy remembers about the chat goes with it: the next message is then
// sent without the cache and the one after writes all of it again. So for KEEP_AWAKE
// minutes after the last chat message the proxy requests its own public address every
// 10 minutes (RENDER_EXTERNAL_URL, which Render sets). KEEP_AWAKE=0 switches this off.
const KEEP_AWAKE_MIN = Math.max(0, parseInt(env('KEEP_AWAKE', '120'), 10) || 0);
const SELF_URL = (env('KEEP_AWAKE_URL') || env('RENDER_EXTERNAL_URL')).replace(/\/+$/, '');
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
//   5. Repeating lore: lines of the changing system text that came back word for
//      word are sent from the cache too. On a turn where the history is written to
//      the cache again anyway they go into system blocks behind the stable prefix
//      (the last of them marked). On any other turn they go in front of the user's
//      newest message and stay with that message in the remembered history.
//   6. The system prompt always ends with the same short unmarked block when the
//      block before it is marked, so the marked blocks are cached the same way
//      whether or not something follows them.
//   7. Guards: three marked requests in a row without a cache read switch marking
//      off until the prefix matches the previous request again. Separately, history
//      marks stop for a while when the history is written but rarely read back.

const CACHEABLE_TYPES = new Set(['text', 'image', 'document', 'tool_use', 'tool_result']);
const START_PLACEHOLDER = '[Start of conversation]';
// Always the last system block when the block before it is marked. A marked block
// is cached differently when nothing follows it, so without this the cached system
// text was written again whenever a block appeared or disappeared behind it.
const SYSTEM_END = '[End of the fixed part of the bot\'s setup. Context that changes from turn to turn, if there is any, comes with the user\'s messages.]';
const TTL_MS = CACHE_TTL === '1h' ? 60 * 60 * 1000 : 5 * 60 * 1000;
const GUARD_MISSES = 3;       // marked requests in a row without a cache read before marking stops
const GUARD_MAX_COOLDOWN = 64;
const MIN_KEPT_MESSAGES = 4;  // an anchor never leaves fewer messages than this
const TRAILING_SLACK = 3;     // trailing messages the frontend may re-inject or rewrite each turn
const LORE_MIN_RUN = 800;      // a repeating stretch of lore must be at least this long (chars) to be cached
const LORE_MIN_BLOCK = 2000;   // and a new system block of them at least this long
const LORE_MAX_BLOCKS = 6;     // more lore blocks than this are merged
const LORE_SEEN_SPAN = 2;      // a line repeats if it was in one of this many requests before
const LORE_SEEN_KEEP = 60;     // requests after which a line that was not sent again is forgotten
const LORE_STALE_MAX = 12;     // a cached line counts as gone once it was missing for this many requests
const LORE_STALE_SHARE = 0.25; // blocks are redone once this share of them is gone (carrying a line costs far less than writing its block again)
const LORE_STALE_LIMIT = 24;   // or once a line was missing for this many requests
const LORE_FORCE_SHARE = 0.45; // this share of all cached lore missing: redone at once, not on the next turn the history is written again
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

// Messages the translator made out of a system note that came after the chat had
// started (only used to label them in the [shape] log line).
const systemNotes = new WeakSet();
const placeholderMessage = () => ({ role: 'user', content: [{ type: 'text', text: START_PLACEHOLDER }] });

function isPlaceholder(m) {
  const c = m && m.content;
  return Boolean(m && m.role === 'user' && Array.isArray(c) && c.length === 1 && c[0] && c[0].type === 'text' && c[0].text === START_PLACEHOLDER);
}

// JanitorAI puts a user message of one full stop in front of a trimmed chat that
// would otherwise start with the bot. It is not part of the chat and comes and
// goes as the trimming moves, so it is left out like the proxy's own placeholder.
function isFiller(m, next) {
  const c = m && m.content;
  if (!(m && m.role === 'user' && next && next.role === 'assistant' && Array.isArray(c) && c.length === 1 && c[0] && c[0].type === 'text' && typeof c[0].text === 'string')) return false;
  const t = c[0].text.trim();
  return t.length <= 3 && !/[\p{L}\p{N}]/u.test(t);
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
  // att: per message, the lines of repeating lore sent in front of it (or null)
  return { msgs: msgs.slice(), sigs: infos.map((i) => i.sig), chars, att: msgs.map(() => null), cap: sumOf(chars), trimming: false };
}

// Brings the remembered history up to date with the incoming list: keeps what was
// remembered up to the first message that differs, then follows the incoming list.
// Returns null if the two do not overlap (another chat), otherwise
//   start     : index in the incoming list of the first remembered message
//               (negative = that many remembered messages are older than the list)
//   continues : the old messages are all still there, apart from a few at the very end
function reconcileHistory(hist, msgs, infos) {
  const sigs = infos.map((i) => i.sig);
  let d = findRun(hist.sigs, sigs.slice(0, 2));
  if (d < 0) {
    const k = findRun(sigs, hist.sigs.slice(0, 2));
    if (k < 0) return null;
    d = -k;
  }
  let i = Math.max(0, d);
  while (i < hist.sigs.length && i - d < sigs.length && hist.sigs[i] === sigs[i - d]) i++;
  // Remembered messages older than the incoming list are only sent again when the
  // list plainly belongs to the same chat: it agrees with what is remembered on
  // everything but its last few messages. Otherwise trust the incoming list alone.
  if (d > 0 && i - d < Math.max(3, sigs.length - 1 - TRAILING_SLACK)) return null;
  const continues = i >= hist.sigs.length - TRAILING_SLACK;
  hist.msgs = hist.msgs.slice(0, i).concat(msgs.slice(i - d));
  hist.sigs = hist.sigs.slice(0, i).concat(sigs.slice(i - d));
  hist.chars = hist.chars.slice(0, i).concat(infos.slice(i - d).map((x) => x.chars));
  hist.att = hist.att.slice(0, i).concat(msgs.slice(i - d).map(() => null));
  return { start: -d, continues };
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
  hist.att = hist.att.slice(cut);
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
// for word on every turn, only at a different place. Lines that did so are sent
// from the cache instead of at full price, in two places:
//
//   * in system blocks behind the stable prefix. Changing anything there means the
//     history behind it is written to the cache again, which costs more than it
//     saves. So these blocks are only touched on a turn where the history is
//     written again anyway (it drops its oldest part every few turns), and then
//     only by adding a block at the end, or by redoing the blocks from the first
//     one that holds lines the frontend stopped sending.
//   * on all other turns: in front of the user's newest message, where they stay
//     for as long as that message is in the remembered history. They are written
//     to the cache once, with that message, and read from it afterwards.
//
// A line the frontend stops sending stays where it is until its block is redone.
// Reading a line from the cache costs a twentieth of sending it; writing a block
// again costs more than sending it. So a block is only redone when a good part of
// it is gone (LORE_STALE_SHARE), or a line of it was missing for LORE_STALE_LIMIT
// requests, and then on the next turn on which the history is written again.

const splitLines = (s) => s.match(/[^\n]*\n|[^\n]+$/g) || [];
const charsOf = (lines) => sumOf(lines.map((l) => l.length));
const blockText = (lines) => lines.map((l) => (l.endsWith('\n') ? l : l + '\n')).join('');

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
  let missingChars = 0;
  const missing = new Set();
  for (const [l, n] of want) if (n > 0) { missingChars += l.length * n; missing.add(l); }
  return { pieces: pieces.filter((x) => x.trim().length), missingChars, missing };
}

// A line that only opens or closes a section, such as [[MEMORY_END]], </lore> or ---.
const isMarker = (l) => l.length <= 80 && /^\s*(\[{1,2}\/?[\w .:-]*\]{1,2}|<\/?[\w .:-]+>|[-=*_#~]{3,})\s*$/.test(l);

// Splits the pieces into the lines that repeat (those in a stretch of at least
// LORE_MIN_RUN characters of lines for which `repeats` holds) and what is left.
// Marker lines at either end of a stretch stay with the text next to them, so that
// a section that changes every turn keeps its opening and closing line.
function splitRepeating(pieces, repeats) {
  const keep = [];
  const rest = [];
  for (const piece of pieces) {
    let cur = '';
    let run = [];
    const flush = () => {
      let a = 0;
      let b = run.length;
      while (a < b && isMarker(run[a])) a++;
      while (b > a && isMarker(run[b - 1])) b--;
      const body = run.slice(a, b);
      if (charsOf(body) >= LORE_MIN_RUN) {
        cur += run.slice(0, a).join('');
        if (cur) rest.push(cur);
        keep.push(...body);
        cur = run.slice(b).join('');
      } else cur += run.join('');
      run = [];
    };
    for (const line of splitLines(piece)) {
      if (repeats(line)) run.push(line); else { flush(); cur += line; }
    }
    flush();
    if (cur) rest.push(cur);
  }
  return { keep, rest: rest.filter((x) => x.trim().length) };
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

// Repeating lore in front of a user message, where it stays.
function attachedBlock(lines) {
  return {
    type: 'text',
    text: '[Context from the bot\'s setup (world information, memory, scenario), in force from this point of the chat on. It comes from the system, not from the user.]\n'
      + blockText(lines)
      + '[End of context.]\n\n',
  };
}

const withAttached = (m, lines) => (lines ? { ...m, content: [attachedBlock(lines), ...m.content] } : m);

// --- keeping the instance awake ----------------------------------------------
let awakeUntil = 0;
let awakeTimer = null;
let awakeFailed = false;
function stayAwake() {
  if (!KEEP_AWAKE_MIN || !SELF_URL) return;
  awakeUntil = Date.now() + KEEP_AWAKE_MIN * 60000;
  if (awakeTimer) return;
  awakeTimer = setInterval(async () => {
    if (Date.now() >= awakeUntil) {
      clearInterval(awakeTimer);
      awakeTimer = null;
      console.log(`[keep awake] no message for ${KEEP_AWAKE_MIN} min, no longer keeping the instance awake`);
      return;
    }
    try {
      const r = await fetch(`${SELF_URL}/health`, { signal: AbortSignal.timeout(20000) });
      await r.arrayBuffer();
      awakeFailed = false;
    } catch (e) {
      if (!awakeFailed) console.log(`[keep awake] could not reach ${SELF_URL}/health: ${e && e.message}`);
      awakeFailed = true;
    }
  }, 10 * 60000);
  awakeTimer.unref();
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
      hist: null,       // the history as sent upstream: { msgs, sigs, chars, att, cap, trimming }
      learnedT: null,   // trailing messages the frontend re-injects every turn
      lore: null,       // repeating lines of the changing system text, as system blocks: { blocks, sentAt, flaky }
      seen: new Map(),  // line of the system text -> the request it was last sent in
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

  // A placeholder in front of a history that starts with the bot (the translator's
  // own, or the frontend's one-character filler) is not part of the chat, so it is
  // left out of the comparisons and of the remembered history.
  const incoming = Array.isArray(body.messages) ? body.messages : [];
  let real = isPlaceholder(incoming[0]) ? incoming.slice(1) : incoming;
  if (isFiller(real[0], real[1])) real = real.slice(1);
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
      mem.lore = null; mem.seen = new Map();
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

  // 2. The history. It can be read from the cache when everything sent before it
  //    is unchanged: the whole system text, or (with the changing part moved to
  //    the end) just its stable prefix.
  const histMode = CACHING && Boolean(prev) && real.length > 0 && (sysSame || (VOLATILE_PLACEMENT === 'end' && stableLen > 0));
  const histOff = mem.n <= mem.histOffUntil;
  const remember = histMode && ANCHOR_DROP > 0 && !histOff;
  let hist = mem.hist;
  const rec = hist && real.length ? reconcileHistory(hist, real, infos) : null;
  if (!rec) hist = mem.hist = newHistory(real, infos);
  hist.cap = Math.max(hist.cap, inChars);
  // A chat that fits is always sent from its first message. A start that moved
  // means the frontend is trimming.
  if (rec && rec.start !== 0) hist.trimming = true;
  // No remembered history in use: follow the incoming list as it is.
  if (!remember) hist = mem.hist = { ...newHistory(real, infos), cap: hist.cap, trimming: hist.trimming };
  // Also after the user went back a few messages or edited one: what comes
  // before the change is still in the cache and is read from there.
  const historyStable = remember ? Boolean(rec) : histMode && Boolean(rec) && rec.continues && rec.start === 0;
  // Nothing of the history is in the cache if the last request did not mark it
  // or the cache has expired, so it can be rearranged at no cost.
  let free = !rec || !prev.histMarked || gapMs >= TTL_MS;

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

  // 4. The system prompt: the stable prefix is marked. With `split`, everything
  //    behind it leaves the system prompt.
  const placed = [];
  const sysMarked = active && stableLen > 0 && markSystemPrefix(body, stableLen, cc);
  const split = sysMarked && toEnd && isPlainUser(real[real.length - 1]);

  // 5. Repeating lore, first part: what is cached, and what of it the frontend
  //    no longer sends.
  const loreBefore = prev && prev.lore ? prev.lore : [];
  const loreOn = LORE_CACHE && split && Boolean(prev);
  const repeats = (l) => (mem.seen.get(l) || -Infinity) >= mem.n - LORE_SEEN_SPAN;
  const missingFor = (l) => mem.n - (mem.seen.get(l) || 0); // requests since the line was last sent
  let lore = null;
  let cover = null;
  let loreNote = '';
  let tidyAll = false;
  if (loreOn) {
    // Nothing of the blocks is left in the cache: start again.
    if (!mem.lore || now - mem.lore.sentAt >= TTL_MS) mem.lore = { blocks: [], sentAt: 0, flaky: new Set() };
    lore = mem.lore;
    const cached = lore.blocks.flat().concat(hist.att.flatMap((a) => a || []));
    cover = coverLines(volatile, cached);
    for (const l of cover.missing) if (l.trim().length) lore.flaky.add(l);
    // Redone at once, although the history is then written to the cache again:
    // when much of the cached lore is gone, or a line of it was missing for very long.
    const tooMuch = cached.length > 0 && cover.missingChars > LORE_FORCE_SHARE * charsOf(cached);
    const tooLong = [...cover.missing].some((l) => l.trim().length > 0 && missingFor(l) >= 2 * LORE_STALE_LIMIT);
    if (tooMuch) tidyAll = true;
    if ((tooMuch || tooLong) && !free) {
      free = true;
      loreNote = tooMuch ? 'much of it was no longer sent, so it was put together again' : `part of it was not sent for ${2 * LORE_STALE_LIMIT} messages, so it was put together again`;
    }
  }
  // The history behind the lore blocks is only read from the cache if they are
  // the same ones as last time.
  if (!arraysEqual(lore ? lore.blocks.map(blockText) : [], loreBefore)) free = true;

  // 6. The remembered history: add what is new, drop the oldest part when it has
  //    outgrown the largest history the frontend ever sent.
  let start = remember && rec ? rec.start : 0;
  let reanchored = false;
  if (remember) {
    // The frontend now sends a good deal more history than is remembered (it had
    // less room when the remembered history was last cut): take it back, although
    // the history is then written to the cache again.
    if (start > 0 && sumOf(hist.chars) < (1 - ANCHOR_DROP) * inChars) free = true;
    const first = hist.sigs[0];
    if (free && start > 0) { // older messages the frontend still sends: take them back
      hist.msgs = real.slice(0, start).concat(hist.msgs);
      hist.sigs = inSigs.slice(0, start).concat(hist.sigs);
      hist.chars = infos.slice(0, start).map((i) => i.chars).concat(hist.chars);
      hist.att = real.slice(0, start).map(() => null).concat(hist.att);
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
  }

  // 7. Repeating lore, second part. On a turn where the history is written to
  //    the cache again anyway, the system blocks are brought up to date; on any
  //    other turn, new repeating lines go in front of the user's newest message.
  let rest = volatile; // what is sent at full price, in front of the user's newest message
  let attachedNow = 0;
  if (loreOn) {
    if (free || reanchored) {
      hist.att.fill(null);
      // Which blocks to redo: from the first one with lines that are gone, where
      // enough of the blocks from there on is gone to be worth writing them again.
      const gone = (l, limit) => cover.missing.has(l) && l.trim().length > 0 && missingFor(l) >= limit;
      const goneChars = lore.blocks.map((b) => charsOf(b.filter((l) => gone(l, tidyAll ? 0 : LORE_STALE_MAX))));
      const sizes = lore.blocks.map(charsOf);
      let from = lore.blocks.length;
      for (let j = 0; j < lore.blocks.length; j++) {
        const pays = sumOf(goneChars.slice(j)) > (tidyAll ? 0 : LORE_STALE_SHARE * sumOf(sizes.slice(j)));
        if ((pays && goneChars[j] > 0) || lore.blocks[j].some((l) => gone(l, LORE_STALE_LIMIT))) { from = j; break; }
      }
      const redo = (at) => {
        const kept = lore.blocks.slice(0, at);
        const redone = new Set(lore.blocks.slice(at).flat());
        const add = splitRepeating(coverLines(volatile, kept.flat()).pieces, (l) => repeats(l) || redone.has(l)).keep;
        // What was there all along goes in front of what comes and goes, so that
        // the next time only the second of the two has to be written again.
        const steady = [];
        const others = [];
        let toSteady = false;
        for (const l of add) {
          if (l.trim().length) toSteady = redone.has(l) && !lore.flaky.has(l);
          (toSteady ? steady : others).push(l);
        }
        if (charsOf(steady) >= LORE_MIN_BLOCK && charsOf(others) >= LORE_MIN_BLOCK) return kept.concat([steady, others]);
        return charsOf(add) >= LORE_MIN_BLOCK ? kept.concat([add]) : kept;
      };
      let blocks = redo(from);
      if (blocks.length > LORE_MAX_BLOCKS) blocks = redo(1); // too many: all but the first become one or two
      lore.blocks = blocks;
      cover = coverLines(volatile, blocks.flat());
    }
    let pieces = cover.pieces;
    const lastIdx = hist.msgs.length - 1;
    // Only where the newest message stays the newest one until the next turn, and
    // not on a retry of a turn that already has its lines.
    if (remember && rec && mem.learnedT === 0 && !hist.att[lastIdx]) {
      const found = splitRepeating(pieces, repeats);
      if (found.keep.length) {
        hist.att[lastIdx] = found.keep;
        attachedNow = charsOf(found.keep);
        pieces = found.rest;
      }
    }
    rest = joinPieces(pieces);
  }
  const loreStale = cover ? cover.missingChars : 0;

  // 8. Apply.
  let dropped = 0;
  let restored = 0;
  let moved = 0;
  let loreTexts = [];
  let sentHistory = false;
  if (active) {
    if (remember) {
      const sent = hist.msgs.map((m, i) => withAttached(m, hist.att[i]));
      if (sent[0].role !== 'user') sent.unshift(placeholderMessage());
      body.messages = sent;
      sentHistory = true;
      dropped = Math.max(0, start);
      restored = Math.max(0, -start);
    }
    const msgs = body.messages;
    if (sysMarked) {
      placed.push(stableLen === sysText.length ? 'system' : `system[first ${stableLen} chars]`);
      if (split) {
        // Only the stable prefix and the repeating lore stay in the system prompt;
        // the rest goes in front of the user's newest message, after the cached history.
        body.system = body.system.slice(0, body.system.findIndex((b) => b.cache_control) + 1);
        if (lore && lore.blocks.length) {
          loreTexts = lore.blocks.map(blockText);
          loreTexts.forEach((text, k) => body.system.push(k === loreTexts.length - 1 ? { type: 'text', text, cache_control: cc } : { type: 'text', text }));
          lore.sentAt = now;
          placed.push(`lore[${sumOf(loreTexts.map((x) => x.length))} chars${loreTexts.length > 1 ? ` in ${loreTexts.length} blocks` : ''}]`);
        }
        if (rest.trim().length) {
          const i = msgs.length - 1;
          const k = sentHistory && hist.att[hist.msgs.length - 1] ? 1 : 0; // behind the lines that stay with this message
          msgs[i] = { ...msgs[i], content: [...msgs[i].content.slice(0, k), volatileBlock(rest), ...msgs[i].content.slice(k)] };
          moved = rest.length;
        }
      }
      // A marked block is never the last one (see SYSTEM_END).
      if (body.system[body.system.length - 1].cache_control) body.system.push({ type: 'text', text: SYSTEM_END });
    } else if (!sysOk && sysSame && markLast(body.system, cc)) {
      placed.push('system');
    }
  }
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const sentSigs = sentHistory ? hist.sigs.slice() : inSigs;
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
    const mark = (i, k) => {
      if (i < 0 || budget <= 0) return;
      const copy = { ...msgs[i], content: msgs[i].content.map((b) => ({ ...b })) };
      if (k === undefined) { if (!markLast(copy.content, cc)) return; } else copy.content[k].cache_control = cc;
      msgs[i] = copy; budget--; histMarked = true; placed.push(`msg[${i + 1}/${n}]${k === undefined ? '' : ' lore'}`);
    };
    if (sentHistory && t === 0 && hist.att[hist.msgs.length - 1]) {
      // The newest message carries lore that stays with it: everything up to
      // the end of that lore is the same on the next turn.
      mark(n - 1, 0);
    } else if (t !== null) {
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

  const loreLen = sumOf(loreTexts.map((x) => x.length));
  const attLen = sentHistory ? sumOf(hist.att.map((a) => (a ? charsOf(a) : 0))) : 0;

  if (DEBUG_PREFIX) {
    let line = `system ${sysBlocks} block(s), ${sysText.length} chars | messages ${real.length}, ${inChars} chars`;
    if (!prev) {
      line += ' | first request since restart, nothing to compare yet';
    } else {
      line += ` | ${gapMs < 90000 ? `${Math.round(gapMs / 1000)} s` : `${Math.round(gapMs / 60000)} min`} since the previous message`;
      if (sysSame) {
        line += ' | system: SAME as previous request';
      } else {
        const snip = (s) => JSON.stringify(s.slice(Math.max(0, common - 40), common + 80));
        line += ` | system: CHANGED at char ${common} of ${sysText.length} (was ${prev.sysText.length} chars) | was ${snip(prev.sysText)} | now ${snip(sysText)}`;
      }
      const shared = lcpLength(prev.inSigs, inSigs);
      line += ` | history: first ${shared} of ${real.length} messages match the previous request`;
      if (shared === 0 && real.length) line += rec ? ' (the start of the chat moved)' : ' (a different chat)';
      if (rec && !rec.continues) line += ' (an earlier message was changed or removed)';
    }
    line += ` | stable system: ${stableLen} chars`;
    if (volatile.length) {
      line += ` | changing system text: ${volatile.length} chars, ${split ? `${moved} of them sent in front of the newest message at full price` : 'left in the system prompt'}`;
      if (prev) {
        // How much of it repeats from one turn to the next.
        const before = new Set(splitLines(prev.sysText));
        const repeated = sumOf(splitLines(volatile).map((l) => (before.has(l) ? l.length : 0)));
        line += ` (${Math.round((100 * repeated) / volatile.length)}% of it in lines also sent last turn)`;
      }
      if (loreLen || attLen) {
        const changed = !arraysEqual(loreTexts, loreBefore);
        line += ` | repeating lore: ${loreLen} chars cached in the system prompt${loreTexts.length > 1 ? ` (${loreTexts.length} blocks)` : ''}${changed ? (loreBefore.length ? ' (changed this turn)' : ' (new)') : ''}`
          + `, ${attLen} chars cached with the history${attachedNow ? ` (${attachedNow} new this turn)` : ''}`
          + (loreStale ? `, ${loreStale} chars of it no longer sent by the frontend` : '');
      } else if (!LORE_CACHE) line += ' | repeating lore: LORE_CACHE=off';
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
    const shape = (m, i) => `${systemNotes.has(m) ? 's' : m.role === 'assistant' ? 'a' : 'u'}${infos[i].chars}#${infos[i].sig.slice(0, 4)}`;
    const headN = Math.min(4, real.length);
    const tailN = Math.min(3, real.length - headN);
    let outline = real.slice(0, headN).map(shape).join(' ');
    if (tailN > 0) outline += ` … ${real.slice(-tailN).map((m, k) => shape(m, real.length - tailN + k)).join(' ')}`;
    const fit = !prev ? 'nothing remembered yet' : rec ? `lines up with the remembered history at ${rec.start}${rec.continues ? '' : ', an earlier message changed'}` : 'does not line up with the remembered history';
    console.log(`[shape key=…${tag || '?'}] ${real.length} messages${real.length < incoming.length ? ' (without the filler in front)' : ''}: ${outline} | ${fit} | sending ${hist.msgs.length}`);
  }

  // Shares of the sent prompt that are the marked system blocks and the history,
  // to split the cache read into system and history in the usage line.
  const sysSent = sysOk && Array.isArray(body.system) ? sumOf(body.system.map((b) => b.text.length)) : sysText.length;
  const msgChars = msgs.map((m) => JSON.stringify((m && m.content) || null).length);
  const sentChars = sysSent + sumOf(msgChars);
  const sysShare = placed.length && stableLen > 0 && sentChars > 0 ? (stableLen + loreLen) / sentChars : 0;
  const histShare = sentChars > 0 && msgChars.length ? (sumOf(msgChars) - msgChars[msgChars.length - 1]) / sentChars : 0;
  // Judge the history marks on requests where a read was possible at all.
  const probe = histMarked && prev && prev.histMarked && gapMs < TTL_MS ? { sysShare, histShare } : null;

  // Which lines of the system text were sent lately (for the repeating lore).
  if (LORE_CACHE && sysOk) {
    for (const l of splitLines(sysText)) mem.seen.set(l, mem.n);
    if (stableLen > 0) for (const l of splitLines(volatile)) mem.seen.set(l, mem.n);
    if (mem.n % 20 === 0) for (const [l, at] of mem.seen) if (at < mem.n - LORE_SEEN_KEEP) mem.seen.delete(l);
  }

  mem.prev = { sysText, sysBlocks, inSigs, sentSigs, at: now, stableLen, lore: loreTexts.length ? loreTexts : null, marked: placed.length > 0, histMarked };

  if (!CACHING) return { skipped: 'caching switched off (CACHE=off)' };
  if (g.off) return { skipped: 'cache guard is off, no breakpoints' };
  return {
    placed, trailing: t === null ? 'unknown' : t, ttl: CACHE_TTL,
    stableLen, anchorIndex: start, dropped, restored, reanchored, moved, sysShare, ifNoRead,
    placement: VOLATILE_PLACEMENT, lore: loreLen + attLen,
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

const OUTPUT_PRICE_MULT = 5; // output costs five times the input price on every model in the table

function priceFor(model) {
  const m = String(model || '').toLowerCase();
  for (const [frag, base, readMult] of PRICE_TABLE) if (m.includes(frag)) return { base, readMult };
  return null;
}

const totals = { requests: 0, cacheRead: 0, cacheWrite: 0, uncached: 0, output: 0, savedUsd: 0, spentUsd: 0, startedAt: new Date().toISOString() };

function recordUsage(model, usage, tag, cacheInfo, stopReason) {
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
    totals.spentUsd += withCache + (out * p.base * OUTPUT_PRICE_MULT) / 1e6;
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
    console.log(`[usage key=…${tag}] ${model} | input ${totalIn} = cached ${read} (${pct}%) + newly-cached ${write} + uncached ${fresh} | output ${out}${stopReason && stopReason !== 'end_turn' ? ` (stopped: ${stopReason})` : ''}${savedTxt}${bp}${cp}`);
  }
}

// Parse Anthropic SSE lines incrementally to pick out usage.
function makeSseUsageTracker(onEvent) {
  let buffer = '';
  const usage = {};
  let model = null;
  let stopReason = null;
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
        } else if (evt.type === 'message_delta') {
          if (evt.usage) Object.assign(usage, evt.usage);
          if (evt.delta && evt.delta.stop_reason) stopReason = evt.delta.stop_reason;
        }
        if (onEvent) onEvent(evt);
      }
    },
    result() { return { usage, model, stopReason }; },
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
  stayAwake();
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
      try { const j = JSON.parse(text); recordUsage(j.model || body.model, j.usage, auth.tag, cacheInfo, j.stop_reason); } catch { /* ignore */ }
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
  recordUsage(r.model || body.model, r.usage, auth.tag, cacheInfo, r.stopReason);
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
      const note = { role: 'user', content: blocks }; // mid-chat system note -> user turn
      systemNotes.add(note);
      messages.push(note);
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

// ----------------------------------------------------------------------------
// In-chat commands
// ----------------------------------------------------------------------------
// A chat message can carry commands for the proxy, written as //name:
//   //help   //status   //dice_roll 2d6+3   //dice_char on|off|this
// They are taken out of the message before the model sees it. What the proxy has
// to say is put in front of the reply between PROXY_OPEN and PROXY_CLOSE, and that
// note is taken out again when the reply comes back as history.
//
// The whole message list is rewritten the same way on every request: a command is
// removed wherever it stands, and the result of a dice roll is read back from the
// note in the reply that followed it. So a message reads the same on every turn
// and the cache is not disturbed. A message without commands or notes is not
// touched at all. COMMANDS=off switches all of this off.
const COMMANDS = env('COMMANDS', 'on').toLowerCase() !== 'off';
const PROXY_OPEN = '​<proxy>\n';
const PROXY_CLOSE = '\n​</proxy>';
const PROXY_NOTE_RE = /​?<proxy>[\s\S]*?<\/proxy>[ \t]*\n*/g;
const COMMAND_RE = /(^|\s)\/\/(help|status|aboutme|dice_help|dice_roll|roll|dice_char)(?!\w)(?:[ \t]+(?!\/\/)(\S+))?/gi;
const DICE_LINE_RE = /^(?:🎲\s*)?((?:\d+)?d\d+(?:[+-]\d+)? roll: \d+(?: \+ \d+)*(?: [+-] \d+)?(?: = -?\d+)?)$/;
const DICE_EXAMPLES = '//dice_roll d20, //dice_roll 2d6+3, //dice_roll 3d8-1';
const HELP_TEXT = [
  'Proxy commands. Type them in a chat message; they are taken out before the bot reads it.',
  '//help : this list',
  '//status : the proxy\'s settings and what the cache has saved since it last started',
  `//dice_roll 2d6+3 : real dice, rolled by the proxy. You see the result at the top of the reply and the bot is told it. Other examples: ${DICE_EXAMPLES}`,
  '//dice_char on | off | this : a hidden d20 roll for the character with every message, which the bot uses when it fits. "this" is for one message only.',
  'A message with nothing but //help, //status or //dice_char on/off is answered by the proxy itself and costs nothing.',
].join('\n');

// Settings changed from the chat, per API key. Lost when the proxy restarts; the
// last //dice_char on|off still in the chat is then taken as the starting value.
const chatPrefs = new Map();
function getPrefs(keyHash, fromChat) {
  let p = chatPrefs.get(keyHash);
  if (!p) {
    p = { diceChar: fromChat === 'on' };
    if (chatPrefs.size >= MAX_KEYS) chatPrefs.delete(chatPrefs.keys().next().value);
    chatPrefs.set(keyHash, p);
  }
  return p;
}

function parseDice(arg) {
  const m = /^(\d{1,3})?d(\d{1,4})(?:([+\-pm])(\d{1,4}))?$/i.exec(String(arg || ''));
  if (!m) return null;
  return {
    count: clamp(parseInt(m[1] || '1', 10), 1, 100),
    faces: clamp(parseInt(m[2], 10), 2, 1000),
    extra: m[3] ? (/[+p]/i.test(m[3]) ? 1 : -1) * parseInt(m[4], 10) : 0,
  };
}

// "2d6+3 roll: 4 + 3 + 3 = 10"; DICE_LINE_RE reads exactly this back.
function rollDice({ count, faces, extra }) {
  const rolls = Array.from({ length: count }, () => crypto.randomInt(1, faces + 1));
  let s = `${count > 1 ? count : ''}d${faces}${extra > 0 ? `+${extra}` : extra < 0 ? `${extra}` : ''} roll: ${rolls.join(' + ')}`;
  if (extra) s += ` ${extra < 0 ? '-' : '+'} ${Math.abs(extra)}`;
  if (extra || rolls.length > 1) s += ` = ${rolls.reduce((a, b) => a + b, 0) + extra}`;
  return s;
}

const diceNote = (results) => `[Dice rolled by the system for this message, not chosen by the user: ${results.join('; ')}.]`;
const charDiceNote = (n) => `[Hidden dice, rolled by the system: the character's d20 roll for this turn is ${n}. One is made with every message. Use it only if it is relevant.]`;

// Takes the commands out of one piece of text.
function takeCommands(text) {
  const found = [];
  if (typeof text !== 'string' || !text.includes('//')) return { text, found };
  const out = text.replace(COMMAND_RE, (all, lead, rawName, arg) => {
    let name = rawName.toLowerCase();
    if (name === 'aboutme') name = 'status';
    if (name === 'roll') name = 'dice_roll';
    let value = null;
    if (name === 'dice_roll') value = parseDice(arg);
    else if (name === 'dice_char' && /^(on|off|this)$/i.test(arg || '')) value = arg.toLowerCase();
    found.push({ name, value, raw: arg || '' });
    return value || !arg ? '' : lead + arg; // a word that is not this command's argument stays in the message
  });
  return found.length ? { text: out.trim(), found } : { text, found };
}

const textsOf = (m) => (typeof m.content === 'string' ? [m.content]
  : Array.isArray(m.content) ? m.content.filter((p) => p && p.type === 'text' && typeof p.text === 'string').map((p) => p.text) : []);
function mapTexts(m, fn) {
  if (typeof m.content === 'string') return { ...m, content: fn(m.content) };
  if (Array.isArray(m.content)) return { ...m, content: m.content.map((p) => (p && p.type === 'text' && typeof p.text === 'string' ? { ...p, text: fn(p.text) } : p)) };
  return m;
}
function addText(m, extra) {
  if (typeof m.content === 'string') return { ...m, content: m.content.trim() ? `${m.content}\n\n${extra}` : extra };
  if (Array.isArray(m.content)) return { ...m, content: [...m.content, { type: 'text', text: extra }] };
  return { ...m, content: extra };
}
const hasContent = (m) => (typeof m.content === 'string' ? m.content.trim().length > 0
  : Array.isArray(m.content) && m.content.some((p) => p && (p.type !== 'text' || (typeof p.text === 'string' && p.text.trim().length > 0))));

function statusText(model, prefs) {
  const totalIn = totals.cacheRead + totals.cacheWrite + totals.uncached;
  const up = Math.floor(process.uptime() / 60);
  const upTxt = up >= 60 ? `${Math.floor(up / 60)} h ${up % 60} min` : `${up} min`;
  const lines = [
    `Claude caching proxy v${VERSION}`,
    `Model: ${model || 'not given'} | effort: ${EFFORT || 'model default'} | room for thinking: ${THINKING_HEADROOM} tokens`,
    `Cache: ${CACHING ? `on, kept for ${CACHE_TTL} after the last message` : 'off'} | stays awake: ${KEEP_AWAKE_MIN && SELF_URL ? `${KEEP_AWAKE_MIN} min after the last message` : 'no'}`,
    `Character dice (//dice_char): ${prefs.diceChar ? 'on' : 'off'}`,
  ];
  if (totals.requests) {
    lines.push(`Since the proxy started ${upTxt} ago: ${totals.requests} replies, ${totalIn ? Math.round((100 * totals.cacheRead) / totalIn) : 0}% of the input read from the cache.`);
    if (totals.spentUsd) lines.push(`Cost in that time: about $${totals.spentUsd.toFixed(2)}. Without the cache it would have been about $${(totals.spentUsd + totals.savedUsd).toFixed(2)}.`);
  } else {
    lines.push(`The proxy started ${upTxt} ago and has not answered a message since.`);
  }
  return lines.join('\n');
}

// Rewrites oa.messages (OpenAI format) and says what to do with this request:
//   reply     text the proxy answers with itself, without calling the model
//   prefix    proxy note to put in front of the model's reply
//   charRoll  add a hidden character roll to this turn
function applyCommands(oa, keyHash, tag) {
  const msgs = Array.isArray(oa.messages) ? oa.messages : null;
  if (!COMMANDS || !msgs) return null;

  let newest = -1; // the user message being answered: the last one, with no reply after it
  for (let i = msgs.length - 1; i >= 0; i--) {
    const role = msgs[i] && msgs[i].role;
    if (role === 'assistant') break;
    if (role === 'user') { newest = i; break; }
  }

  const out = msgs.slice();
  let changed = false;
  let fromChat = null; // the last //dice_char on|off in the earlier messages
  let now = [];        // the commands in the newest message
  const asked = new Set(); // earlier user messages that asked for a dice roll
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'user') {
      if (!textsOf(m).some((t) => t.includes('//'))) continue;
      const found = [];
      const cleaned = mapTexts(m, (t) => { const r = takeCommands(t); found.push(...r.found); return r.text; });
      if (!found.length) continue;
      out[i] = cleaned;
      changed = true;
      if (i === newest) now = found;
      else {
        for (const c of found) if (c.name === 'dice_char' && (c.value === 'on' || c.value === 'off')) fromChat = c.value;
        if (found.some((c) => c.name === 'dice_roll' && c.value)) asked.add(i);
      }
    } else if (m.role === 'assistant') {
      if (!textsOf(m).some((t) => t.includes('<proxy>'))) continue;
      const notes = [];
      out[i] = mapTexts(m, (t) => {
        let hit = false;
        const rest = t.replace(PROXY_NOTE_RE, (note) => { notes.push(note); hit = true; return ''; });
        return hit ? rest.replace(/^\s+/, '') : t;
      });
      if (!notes.length) { out[i] = m; continue; }
      changed = true;
      // The dice this note reports were rolled for the user message it answers.
      const results = [];
      for (const note of notes) for (const line of note.split('\n')) { const d = DICE_LINE_RE.exec(line.trim()); if (d) results.push(d[1]); }
      if (results.length) {
        let j = i - 1;
        while (j >= 0 && out[j] && out[j].role !== 'user' && out[j].role !== 'assistant') j--;
        if (asked.has(j)) out[j] = addText(out[j], diceNote(results));
      }
    }
  }

  // A trimmed chat that starts with an answer of the proxy's own: the frontend's
  // filler message in front of it goes with it.
  if (changed) {
    const chat = [];
    for (let i = 0; i < out.length && chat.length < 2; i++) if (out[i] && (out[i].role === 'user' || out[i].role === 'assistant')) chat.push(i);
    const [h, k] = chat;
    if (k !== undefined && out[h].role === 'user' && typeof out[h].content === 'string' && /^[^\p{L}\p{N}]{1,3}$/u.test(out[h].content.trim())
      && out[k].role === 'assistant' && out[k] !== msgs[k] && !hasContent(out[k])) out[h] = { ...out[h], content: '' };
  }

  const prefs = getPrefs(keyHash, fromChat);
  const lines = [];
  const results = [];
  let once = false;
  let wantsText = false; // a command that only makes sense with a message for the bot
  for (const c of now) {
    if (c.name === 'help' || c.name === 'dice_help') { if (!lines.includes(HELP_TEXT)) lines.push(HELP_TEXT); }
    else if (c.name === 'status') lines.push(statusText(normaliseModel(oa.model), prefs));
    else if (c.name === 'dice_roll') {
      if (c.value) results.push(rollDice(c.value));
      else lines.push(`Could not read the dice${c.raw ? ` "${c.raw.slice(0, 40)}"` : ''}. Examples: ${DICE_EXAMPLES}`);
    } else if (c.name === 'dice_char') {
      if (c.value === 'this') { once = true; wantsText = true; }
      else if (c.value) {
        prefs.diceChar = c.value === 'on';
        lines.push(`Character dice ${c.value}. ${c.value === 'on' ? 'From now on a hidden d20 is rolled for the character with every message.' : 'No more hidden rolls for the character.'}`);
      } else lines.push('Use //dice_char on, //dice_char off or //dice_char this.');
    }
  }

  const answered = newest >= 0 && now.length > 0;
  const direct = answered && !results.length && !hasContent(out[newest]);
  if (direct && wantsText && once) lines.push('//dice_char this is for one message: write it in the same message as what you want to say to the bot.');
  if (results.length) out[newest] = addText(out[newest], diceNote(results));
  if (changed) oa.messages = out;

  const shown = [...lines, ...results.map((r) => `🎲 ${r}`)];
  const note = shown.length ? PROXY_OPEN + shown.join('\n') + PROXY_CLOSE : '';
  if (answered && LOG_REQUESTS) {
    console.log(`[command key=…${tag}] ${now.map((c) => `//${c.name}${c.raw ? ` ${c.raw.slice(0, 20)}` : ''}`).join(', ')}${results.length ? ` -> ${results.join('; ')}` : ''}${direct ? ' | answered by the proxy, nothing sent to Anthropic' : ''}`);
  }
  return {
    reply: direct ? note : null,
    prefix: !direct && note ? `${note}\n\n` : '',
    charRoll: !direct && newest >= 0 && (once || prefs.diceChar),
  };
}

// Adds text for this turn only at the very end of the request, behind every cache
// breakpoint. The message object is replaced, not changed: the one in the
// remembered history must stay as it is.
function addTurnNote(body, text) {
  const i = body.messages.length - 1;
  const m = body.messages[i];
  if (!m || m.role !== 'user' || !Array.isArray(m.content)) return false;
  body.messages[i] = { ...m, content: [...m.content, { type: 'text', text }] };
  return true;
}

async function handleChatCompletions(req, res, oaBody, auth) {
  if (isJanitorTest(oaBody)) return handleJanitorTest(req, res, oaBody, auth);

  const keyHash = sha1(auth.key);
  const cmd = applyCommands(oaBody, keyHash, auth.tag);
  if (cmd && cmd.reply) {
    stayAwake();
    return sendOpenAIText(req, res, { id: `chatcmpl-${crypto.randomUUID()}`, model: normaliseModel(oaBody.model) || 'proxy', text: cmd.reply, stream: Boolean(oaBody.stream) });
  }
  const prefix = cmd ? cmd.prefix : '';

  let body;
  try { body = openaiToAnthropic(oaBody); } catch (e) {
    return sendError(req, res, 400, `Could not translate request: ${e.message}`, 'openai');
  }
  if (!body.model) return sendError(req, res, 400, 'Missing "model". Put a Claude model id (e.g. claude-sonnet-5-5) in the Model field.', 'openai');

  const compat = applyModelCompat(body);
  const cacheInfo = applyCaching(body, keyHash, auth.tag);
  if (cmd && cmd.charRoll) addTurnNote(body, charDiceNote(crypto.randomInt(1, 21)));
  stayAwake();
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
    recordUsage(msg.model || body.model, msg.usage, auth.tag, cacheInfo, msg.stop_reason);
    return sendJson(req, res, 200, {
      id: msg.id || `chatcmpl-${crypto.randomUUID()}`,
      object: 'chat.completion',
      created,
      model: msg.model || body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: prefix + text }, finish_reason: mapStopReason(msg.stop_reason) || 'stop' }],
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

  // The first chunk carries the role, and the proxy's own note when there is one.
  const start = () => { if (!sentRole) { sentRole = true; send(chunk({ role: 'assistant', content: prefix })); } };

  const tracker = makeSseUsageTracker((evt) => {
    switch (evt.type) {
      case 'message_start':
        if (evt.message) { id = evt.message.id || id; model = evt.message.model || model; }
        start();
        break;
      case 'content_block_delta':
        if (evt.delta && evt.delta.type === 'text_delta' && evt.delta.text) {
          start();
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
    start();
    if (!sentText) send(chunk({ content: emptyReplyNote(stopReason) }));
    send(chunk({}, finish || 'stop', { usage: openaiUsage(r.usage) }));
    res.write('data: [DONE]\n\n');
  }
  res.end();
  recordUsage(r.model || body.model, r.usage, auth.tag, cacheInfo, r.stopReason);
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
    console.log(`  commands : ${COMMANDS ? 'on (//help in a chat message lists them)' : 'off (COMMANDS=off)'}`);
    console.log(`  awake    : ${!KEEP_AWAKE_MIN ? 'not kept awake (KEEP_AWAKE=0)' : SELF_URL ? `kept awake for ${KEEP_AWAKE_MIN} min after the last message (KEEP_AWAKE), by requesting ${SELF_URL}/health` : 'not kept awake (no public address known: not on Render, and KEEP_AWAKE_URL is not set)'}`);
    for (const w of CONFIG_WARNINGS) console.log(`  WARNING  : ${w}`);
  });
}

module.exports = { SYSTEM_END, PROXY_OPEN, PROXY_CLOSE, server, stayAwake, applyCommands, addTurnNote, chatPrefs, applyCaching, noteCacheResult, openaiToAnthropic, detectTrailing, normaliseModel, isJanitorTest, memory }; // for tests
