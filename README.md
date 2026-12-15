<div align="center">
  <h1>Claude caching proxy for JanitorAI</h1>
  <p>Prompt caching + 5.x-model compatibility between JanitorAI and the Anthropic API</p>
</div>

<hr />

- [What it does](#what-it-does)
- [Deploying on Render](#deploying-on-render)
- [Setting up JanitorAI](#setting-up-janitorai)
- [Checking that it saves money](#checking-that-it-saves-money)
- [Settings](#settings)
- [Running locally / other hosts](#running-locally--other-hosts)
- [Troubleshooting](#troubleshooting)

## What it does

JanitorAI sends your whole chat (character card, persona, every message so far) to the model on
every single turn, and Anthropic bills all of it as fresh input every time. This proxy sits in
between and adds **prompt-caching breakpoints** (`cache_control`) so that everything except your
newest message is read from Anthropic's cache instead. Cached input costs **10%** of the normal
price (5% on Opus 5.5 / Sonnet 5.5, 2.5% on Fable 5.1), so in a long roleplay the input side of
your bill typically drops by **80–90%**. Output tokens cost the same as before.

It also makes JanitorAI work with the current **5.x models** at all: Opus 5.5, Sonnet 5.5,
Haiku 5.5 and Fable 5.1 reject the `temperature` setting JanitorAI always sends (and a few other
things) with an error. The proxy strips what the model will not accept, sets the thinking effort
(`medium` by default), and leaves room in `max_tokens` so replies don't get cut off before any text
appears.

Zero dependencies, one file, runs on Render's free tier.

## Deploying on Render

You need a Render account (free tier is fine) and a copy of this repository on GitHub.

### 1. Get the code onto GitHub

If you are reading this on GitHub already, skip ahead and use this repo's URL.

Otherwise: sign in to GitHub → **+** (top right) → **New repository** → name it
`janitor-claude-cache-proxy`, keep it **Public**, press **Create repository**. On the empty-repo
page click **uploading an existing file**, open the unzipped project folder and drag **the files
inside it** (not the folder itself) into the upload box — `server.js`, `package.json`, `render.yaml`,
`README.md`, `Dockerfile` and the `test` folder — then press **Commit changes**. `render.yaml` must
end up at the top level of the repo, next to `server.js`; if it lands inside a subfolder Render won't
find it and won't ask for your keys. Copy the repo URL, e.g.
`https://github.com/YOUR-USERNAME/janitor-claude-cache-proxy`.

> If you keep the repo private, connect your GitHub account to Render when it asks and pick the
> repo from the list instead of pasting a URL. Everything else is the same.

### 2. Create the Blueprint

1. Sign in to https://dashboard.render.com. If you see a "what do you want to deploy" screen, press **Skip**.
2. In the left sidebar go to **Blueprints** → **New Blueprint Instance**.
3. Paste the repo URL into **Public Git Repository** and press **Continue**.
4. Put `claude-cache-proxy` (or anything) into **Blueprint Name**.
5. Render reads `render.yaml` and **asks you for two values**:

   | Variable | What to put in |
   |---|---|
   | `ANTHROPIC_API_KEY` | Your Anthropic key from https://console.anthropic.com/settings/keys (starts with `sk-ant-`). It stays on Render; JanitorAI never sees it. |
   | `PROXY_KEY` | A password **you make up** — long and random, e.g. `k9Tq-w3Lm-8vZp-Qa2r`. This is what you'll type into JanitorAI's *API key* field. Anyone who has it can spend on your Anthropic key. |

   If either box is missing, your `render.yaml` didn't upload: check that it is in the root of the repo.
6. Press **Apply** / **Deploy Blueprint**. The first deploy takes a minute or two.
7. Back on the dashboard, click the **claude-cache-proxy** service. Its URL is at the top, like
   `https://claude-cache-proxy-abcd.onrender.com`. Open it in a browser — you should see
   **"Claude caching proxy ● running"** with the exact values to type into JanitorAI. If the page
   shows a yellow *"Configuration needs attention"* box, it tells you which variable to fix.

Both values can be changed later under the service's **Environment** tab (then **Manual Deploy →
Deploy latest commit**, or just wait for the automatic restart).

<details>
<summary>Prefer to put your Anthropic key straight into JanitorAI instead of on Render?</summary>

Leave both prompted values empty (if Render insists on a value, type anything and delete both
variables afterwards in the Environment tab). The proxy then runs in *bring-your-own-key* mode:
whatever `sk-ant-…` key JanitorAI sends is forwarded to Anthropic. Only keys starting with
`sk-ant-` are accepted, so nobody can use your proxy with junk.
</details>

## Setting up JanitorAI

The proxy's landing page shows these with your real URL filled in.

1. Open any chat → menu (top right) → **API Settings** → **Proxy** → **Add Configuration**.
2. Fill in:

   | Field | Value |
   |---|---|
   | Configuration name | anything, e.g. `Claude (cached)` |
   | Model | `claude-sonnet-5-5` — or `claude-opus-5-5`, `claude-haiku-5-5`, `claude-fable-5-1` |
   | Proxy URL / Other API URL | `https://YOUR-APP.onrender.com/v1/chat/completions` |
   | API key | the **`PROXY_KEY`** you made up (or your `sk-ant-…` key in bring-your-own-key mode) |

   If your JanitorAI version has separate *Base URL* and *Endpoint* boxes, use
   `https://YOUR-APP.onrender.com/v1/` and `chat/completions`. If it offers an explicit
   *Claude / Anthropic* format option, use `https://YOUR-APP.onrender.com/v1/messages` instead.
   The bare URL `https://YOUR-APP.onrender.com` also works.
3. Press **Save** (pressing it twice helps with JanitorAI's occasional "network error"), then **Save Settings**.
4. **Reload the JanitorAI page** — it caches old proxy settings — make sure the configuration is **Active**, then press **Test**.
   You should get *"Valid API Key. Configuration works!"*. If not, the error text says what's wrong
   (wrong `PROXY_KEY`, bad model name, Anthropic key rejected, no credit…).
5. Keep **Streaming** on in Generation Settings.

## Checking that it saves money

Render → your service → **Logs**. Every message prints three lines (`[prefix`, `[shape`, `[usage`). The two that matter:

```
[prefix key=…proxy] system 1 block(s), 162208 chars | messages 22, 38665 chars | 2 min since the previous message | system: CHANGED at char 70287 of 162208 (was 162208 chars) | was "…" | now "…" | history: first 0 of 22 messages match the previous request (the start of the chat moved) | stable system: 70287 chars | changing system text: 91921 chars, 2630 of them sent in front of the newest message at full price (98% of it in lines also sent last turn) | repeating lore: 76335 chars cached in the system prompt, 9210 chars cached with the history (3740 new this turn) | placement: end | anchor index -9, dropped 0 of 22 messages, 9 older kept from earlier turns, re-anchored: no
[usage key=…proxy] claude-opus-5-5 | input 73798 = cached 66973 (91%) + newly-cached 1172 + uncached 5653 | output 600 | this turn: $0.0419 instead of $0.2952 | saved so far ≈ $1.39 | breakpoints: system[first 70287 chars], lore[76335 chars], msg[31/31] lore (trailing=0) | cache read ≈ 50065 system + 16908 history | repeating lore: 85545 chars cached | placement=end: 2630 chars of changing system text sent after the history | history: 0 older dropped, 9 kept from earlier turns | compat: dropped temperature, effort=medium, max_tokens +4096 for thinking
```

The `[usage` line:

* **cached**: tokens read from cache (the cheap ones). From the third message after a restart this
  should be most of the input apart from the changing text.
* **newly-cached**: tokens written to cache this turn (normally the previous reply + your new message).
* **uncached**: paid in full. With a lorebook this is the part of the lorebook text that is new this turn.
* **output N (stopped: …)**: why the reply ended, when that was anything but a normal end.
* **breakpoints**: what was marked. `none (nothing has proven stable yet)` on the first message
  after a restart is normal.
* **cache read ≈ … system + … history**: an estimate of how the cached tokens split (cached lore counts as system).
* **repeating lore: N chars cached**: how much lorebook text was sent from the cache (in system blocks, or kept with the history).
* **trailing=N**: how many re-injected trailing blocks (jailbreak / custom prompt) the proxy
  detected and is keeping *outside* the cached prefix.
* **no cache read: …**: shown when a marked request read nothing, with the reason (first write,
  cache expired, or unexpected).
* **compat**: what was adjusted for the model.

The `[prefix` line says what changed since the previous request, which is what decides whether the
cache can hit: how long ago the previous message was (a pause longer than `CACHE_TTL` means the
cache had expired), where the system text changed, how much of it is treated as stable, how much
changing text there is, how much of that is cached and how much is paid in full, and where the history sent to Anthropic
starts (`anchor index`, `dropped`, `kept from earlier turns`, `re-anchored`). It contains a short
snippet of prompt text. The `[shape` line is the outline of the incoming chat without any of its
text (role, length and a fingerprint of the first and last messages). `DEBUG_PREFIX=false` silences both.

`https://YOUR-APP.onrender.com/stats` shows running totals; the landing page shows a summary.

### How the breakpoints are placed (why this isn't just "turn on caching")

Anthropic's cache is a prefix match: an entry written at a marked block is only read back when a
later request is byte-identical up to that block. A cache write costs more than plain input (1.25×,
or 2× with the 1-hour cache), so a mark on text that changes next turn is money spent for nothing.
JanitorAI breaks the prefix in two places: lorebook / memory entries inserted into the bot
definition change from turn to turn, and the chat history is trimmed to a fixed size, so its first
message changes as the chat grows (and jumps around when the lorebook text changes size).

So the proxy only marks what has already proven stable, and rearranges the request so that as much
as possible stays stable:

1. **Nothing on the first request after a restart.** There is nothing to compare it with yet.
2. **Stable system prefix.** The part of the system text that was identical in every request so far
   (cut back to a line break) is sent as its own block and marked.
3. **Changing system text goes to the end** (`VOLATILE_PLACEMENT=end`, the default). Everything
   after the stable prefix (lorebook entries, memory, scenario) is taken out of the system prompt
   and sent in front of your newest message, labelled as context from the bot's setup, so that
   the history before it can be cached. With
   `VOLATILE_PLACEMENT=system` it stays where JanitorAI put it, and the history is then only cached
   on turns where the whole system text is unchanged.
4. **Remembered history.** The proxy keeps the history it sent and only ever adds to the end of it,
   so what it sends can be read from the cache whatever JanitorAI trims at the front. When that
   history has outgrown the largest history JanitorAI ever sent, the oldest part (`ANCHOR_DROP`,
   a third by default) is dropped; that turn writes the history to the cache again. A chat short
   enough not to be trimmed loses nothing. Deleted or edited messages are followed: the proxy never
   sends a message again that the chat no longer contains.
5. **Repeating lore** (`LORE_CACHE=on`, the default). Most lorebook text comes back word for word
   on the next turn, only at a different place. Lines that were also in one of the two requests
   before (in stretches of at least 800 characters) are sent from the cache:
   * in system blocks behind the stable prefix. Changing anything there means the history behind
     it is written to the cache again, so these blocks are only touched on a turn where that
     happens anyway (the history drops its oldest part every few turns), and then only by adding
     a block at the end, or by redoing the blocks from the first one that has lost lines;
   * on every other turn, in front of your newest message, where they then stay for as long as
     that message is in the remembered history. They are written to the cache once, with that
     message, and read from it afterwards.

   Only what is new this turn goes in front of your message at full price, with `[…]` where
   cached text was taken out. A lorebook entry JanitorAI stops sending stays where it is until
   its block is redone: reading it from the cache costs a twentieth of sending it, writing its
   block again costs more than sending it. A block is redone when a quarter of it has not been
   sent for 12 messages, or one line of it for 24 (on the next turn the history is written again;
   after 48 messages at the latest), or at once when almost half of all cached lore is gone.
6. **A fixed end to the system prompt.** A marked block is cached differently when nothing
   follows it. So the system prompt always ends with the same one-line unmarked block, and the
   marked blocks in front of it are read from the cache whether or not a lore block was added.
7. **JanitorAI's filler message.** When the trimmed chat would start with a bot reply, JanitorAI
   puts a user message of one full stop in front. It comes and goes as the trimming moves, so the
   proxy leaves it out (the first message sent is still a user message).
8. **Guards.** Three marked requests in a row without any cache read log
   `[cache guard] off after 3 misses` and stop the marking, so you are not charged the write price
   for nothing. It comes back on when a request's prefix matches the previous one again. Separately,
   history marks pause (`[cache guard] history marks off`) when the history was read back on fewer
   than 2 of the last 6 marked messages.

Trade-offs of the default: the lorebook text lands right before your message instead of at the top,
so the model may lean on it harder (if replies start reciting lore, set `VOLATILE_PLACEMENT=system`);
on turns with a large lorebook the proxy sends more history than JanitorAI did, so the prompt can
be larger than the context size set in JanitorAI; and if you edit or delete a message so old that
JanitorAI no longer sends it, the proxy cannot see that and may go on sending the old version for a
while (`ANCHOR_DROP=0` switches the remembered history off); and a lorebook entry JanitorAI stops
sending can stay in the prompt for some 25 to 50 more messages, so after editing a lorebook entry
the old and the new wording can both be there for that long (`LORE_CACHE=off` sends the lorebook
text exactly as it came, at full price; a restart of the service also clears it).

## Commands you can type in the chat

Write these in a normal chat message in JanitorAI. The proxy takes them out before the bot reads the
message. What the proxy has to tell you appears at the top of the reply between `<proxy>` and
`</proxy>`; that note is yours to read and is removed again before the bot sees the chat history.

| Command | What it does |
|---|---|
| `//help` | Lists the commands. |
| `//status` (or `//aboutme`) | Shows the proxy's settings, whether character dice are on, and what the chat has cost and what the cache has saved since the proxy last started. |
| `//dice_roll 2d6+3` (or `//roll`) | The proxy rolls real dice: `d20`, `2d6`, `3d8-1`, `4d6+2` (`p` and `m` also work for plus and minus). You see the result at the top of the reply, and the bot is told the result together with your message, so neither of you can pick the number. Up to 100 dice with up to 1000 faces. |
| `//dice_char on` / `off` / `this` | A hidden d20 roll for the character with every message, which the bot uses when it fits the scene. `this` rolls for one message only. You are not shown these rolls. |

A message that holds nothing but `//help`, `//status` or `//dice_char on/off` is answered by the
proxy itself: nothing is sent to Anthropic and it costs nothing. Put a command in the same message as
your text and the bot answers as usual.

None of this disturbs the cache: commands and notes are removed the same way on every turn, a dice
result stays attached to the message it was rolled for, and the hidden character roll is added at the
very end of the request, behind everything that is cached. A regenerated reply rolls again.

`//dice_char on` is remembered per API key while the proxy runs. After a restart the proxy takes the
last `//dice_char on` or `off` it finds in the chat JanitorAI sends; if that message has been trimmed
away, type it again. `COMMANDS=off` switches all commands off.

There is no "assistant prefill" switch. Current Claude models (Opus 5.5, Sonnet 5.5, Haiku 5.5 and
others) reject a request that ends with a pre-written start of the bot's reply, and prefills written
to get around the model's content rules are not something this proxy adds. To steer how replies are
written (length, format, staying in character), use JanitorAI's custom prompt or the bot definition;
the proxy passes both on unchanged.

## Settings

All are environment variables on Render (service → **Environment**).

| Variable | Default | Meaning |
|---|---|---|
| `ANTHROPIC_API_KEY` | – | Server-side Anthropic key. Needs `PROXY_KEY` too, otherwise it is ignored (the page warns you). |
| `PROXY_KEY` | – | Password clients send as their API key to use the server-side key. |
| `CACHE_TTL` | `5m` | `5m` or `1h`. See below. |
| `CACHE` | `on` | `off` sends requests without any breakpoints and drops no history, at the normal input price. |
| `VOLATILE_PLACEMENT` | `end` | Where the part of the system text that changes every turn (lorebook, memory, scenario) is sent. `end`: in front of your newest message, so the history stays cacheable. `system`: left where JanitorAI put it. |
| `LORE_CACHE` | `on` | Lorebook text that repeats from turn to turn is sent from the cache, in system blocks or kept with the history (only with `VOLATILE_PLACEMENT=end`). `off`: all of the changing text is sent after the history at full price. |
| `COMMANDS` | `on` | The `//` commands you can type in a chat message (see above). `off` passes every message on as it is. |
| `KEEP_AWAKE` | `120` | Minutes after your last message for which the proxy keeps its Render instance awake (it requests its own `/health` every 10 minutes). `0` switches it off. See below. |
| `ANCHOR_DROP` | `0.33` | How much of the remembered history is dropped when it has outgrown JanitorAI's largest history (`0.33` = the oldest third). Smaller keeps more history but re-writes the cache more often; `0` remembers nothing and sends the history as JanitorAI trimmed it, which is then not cached. |
| `EFFORT` | `medium` | Thinking depth on 5.x models: `low`, `medium`, `high`, `xhigh`, `max`, or empty for the model's default. Thinking tokens are billed as output; `low` is cheaper but gives thinner replies. |
| `THINKING_HEADROOM` | `4096` | Extra `max_tokens` granted on thinking models so the reply isn't cut off before any text. `0` to disable. |
| `DEBUG_PREFIX` | `true` | Print the `[prefix` and `[shape` lines per message (the first includes a short snippet of prompt text). |
| `DEFAULT_MAX_TOKENS` | `2048` | Used when JanitorAI sends no / zero max tokens. |
| `PROXY_ADMIN` | – | Shown on the landing page as "hosted by …" (optional). |
| `LOG_REQUESTS` | `true` | Print the per-message usage line. Keys are never logged. |
| `ANTHROPIC_VERSION` | `2023-06-01` | `anthropic-version` header sent upstream if the client sends none. |
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | Upstream (only for testing). |

### 5-minute vs 1-hour cache (`CACHE_TTL`)

| | `5m` (default) | `1h` |
|---|---|---|
| Cache write price | 1.25× input price | 2× input price |
| Cache read price | same | same |
| Expires after | 5 min without use (each use refreshes it for free) | 1 hour without use |

`5m` is cheapest if you reply within five minutes. If you often pause longer than that mid-chat,
every pause means the whole prompt gets re-written at 1.25× — then `1h` works out cheaper.

### Staying awake between messages (`KEEP_AWAKE`)

Render's free plan stops the service after 15 minutes without a request. The proxy then forgets
what it had learnt about the chat, so the first message afterwards is sent without the cache at the
full price and the second writes everything to the cache again, even when Anthropic's 1-hour cache
was still alive. To avoid that, the proxy requests its own public address every 10 minutes for
`KEEP_AWAKE` minutes after your last message (120 by default), then lets the instance sleep. With
its memory intact, the first message after a long break writes the cache straight away instead of
one message later. The startup lines in the log say whether this is active (`awake : …`); it needs
Render's `RENDER_EXTERNAL_URL` (set automatically) or your own `KEEP_AWAKE_URL`. It counts towards
Render's free instance hours like any other running time.

## Running locally / other hosts

```
npm start      # listens on :10000 — set the variables from .env.example first
npm test       # caching tests with fake requests and a mock Anthropic server (costs nothing)
```

A `Dockerfile` is included for Railway, Fly.io, Koyeb or a VPS; set the same environment variables.
The free Render tier spins the service down after 15 idle minutes, so the first message afterwards
takes 30–60 s (JanitorAI may show a timeout — just resend). Render's *Starter* plan stays warm; on the
free plan the proxy keeps itself awake for a while after each message (`KEEP_AWAKE`, above).

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Render didn't ask for `ANTHROPIC_API_KEY` / `PROXY_KEY` | `render.yaml` wasn't in the repo root, or you created a plain Web Service instead of a Blueprint. Add the two variables by hand in the **Environment** tab. |
| Landing page shows *"Configuration needs attention"* | Read the box; it names the variable. Typically one of the two was left empty. |
| JanitorAI Test: `PROXY ERROR 401: Wrong key…` | The API-key field must contain your `PROXY_KEY`, not your Anthropic key (unless you're in bring-your-own-key mode). |
| `PROXY ERROR 401: … Anthropic rejected the ANTHROPIC_API_KEY stored on Render` | The key on Render is wrong / revoked. Fix it in the Environment tab. |
| `PROXY ERROR 404: model: …` | Typo in the Model field. Use e.g. `claude-sonnet-5-5`. |
| `400 … credit balance` | Top up at console.anthropic.com. |
| Replies are blank / `[The reply hit the max-tokens limit…]` | Raise *Max tokens* in JanitorAI's generation settings, or raise `THINKING_HEADROOM`. |
| `cached` is always 0 in the logs | Read the end of the `[usage` line: `breakpoints: none` means nothing has repeated yet (first message after a restart, or the whole prompt changes every turn); `no cache read: …` gives the reason otherwise, usually a pause longer than `CACHE_TTL`. |
| A large `uncached` figure every turn | The `[prefix` line says how much `changing system text` there is and how much of it is `repeating lore … cached`. What is left over is text a lorebook, script or memory entry writes differently every turn, and that is paid in full. Lower the lorebook's token budget or scan depth in JanitorAI to shrink it. |
| Replies recite lorebook text | The changing text is sent right before your message. Set `VOLATILE_PLACEMENT=system` to leave it at the top (the history is then mostly uncached). |
| The bot still acts on lorebook text you changed or removed | A cached lorebook entry can stay for some 25 to 50 messages after JanitorAI stops sending it. Restart the service on Render (**Manual Deploy → Restart service**) to clear it at once, or set `LORE_CACHE=off` if that matters more than the saving. |
| The first message after a break costs the full price | `first request since restart` in the `[prefix` line means Render had stopped the service. Check the `awake :` line at startup; raise `KEEP_AWAKE` if your breaks are longer than two hours. |
| `[cache guard] history marks off for N messages` | The history was written to the cache but hardly ever read back (for example when earlier messages keep changing), so it is sent unmarked for a while. It retries by itself. |
| `[cache guard] off after 3 misses` | Three marked requests in a row read nothing from the cache, so marking stopped. Usually pauses longer than `CACHE_TTL` (try `CACHE_TTL=1h`). It turns itself back on. |
| *"Network error"* in JanitorAI when saving | JanitorAI quirk: Edit → Save Changes twice, Save Settings, reload, test again. |
