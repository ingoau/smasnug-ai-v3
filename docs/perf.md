# Latency

How fast the bot reacts in Slack, how we measure it, and what we changed.

## Instrumentation

Every turn writes one `turn_timing` thread event and a `turn_timing` log line (`src/core/timing.ts`). Marks are
ms after the user's message (its Slack `ts`):

| mark | where |
|---|---|
| `ingress_received`, `enqueued` | ingress (Socket Mode handler) |
| `intake_start`, `debounce_scheduled` | slack-events job (`intake.ts`) |
| `status_intake` | intake status call returned (DM / mention) |
| `debounce_fired`, `turn_created` | turn-debounce job (`fire.ts`) |
| `run_picked`, `lock_acquired`, `turn_claimed` | thread-run job |
| `status_done` | turn-start status call returned |
| `context_start`, `context_built` (+ spans `ctx_*`) | front turn context (backfill, users.info, history, memory, facts, snapshot) |
| `model_request`, `first_chunk`, `first_tool_input`, `first_reply_delta` | model stream |
| `early_stream_open_call`, `early_stream_open` | the reply's empty stream opened when the reply call begins (`ReplyManager.open`) |
| `stream_open_call`, `stream_started` / `reply_posted`, `stream_stopped` | reply delivery (`stream_started` = first text visible, also with an early stream) |
| `stepN_end`, `loop_done`, `turn_end` | model steps, end of loop, end of turn (status cleared) |

Counters: model steps, input / output / reasoning / cached tokens, prompt chars; notes: tool names per step.
Per-message marks cross processes via a 10-minute Redis hash (`timing:msg:<channel>:<ts>`), written
fire-and-forget.

## Benchmark

`pnpm bench` (`scripts/bench.ts`) runs the real pipeline in-process (ingress handler → slack-events → debounce →
thread-run → front agent with the real OpenRouter model) with `SLACK_FAKE=1`, a fake per-call Slack latency
(`SLACK_FAKE_LATENCY_MS`, bench default 150ms) and the shared rate limiter enabled (`SLACK_FAKE_LIMITER=1`), on its
own database `smasnug_bench` and Redis db 11 on the test servers (never the dev ones; guarded like the tests).

Scenarios (DMs): `hi` ("hi! what can you do?"), `factual` (tcp vs udp), `search` ("search slack for messages
mentioning the hackathon venue…", stubbed results), `ship` ("what's the #ship channel for?"), `research` (spawns a
subagent; the run is cancelled right after the turn). `--parallel N` additionally fires N messages at the same
moment in different threads: 3 threads in one user's DM channel (`par-same-dm`), one DM channel per user
(`par-own-dm`), research DMs (`par-research`, also reports how long the subagent run waited in the queue) and
channel mentions (`par-mention`). `--child N [--child-task hard]` benchmarks subagent runs alone (fixed
instructions, per-step timing from `run_step` events).

```
pnpm bench --runs 3 --parallel 8
MODELS_FILE=other-models.json pnpm bench --child 3   # compare models or efforts (docs/models.md)
```

Model latency (OpenRouter → `openai/gpt-6-luna`) varies a lot run to run (single runs of 15s happen); compare
medians, and phase marks before `model_request` are deterministic enough to compare directly.

## Baseline (before, commit a456c8c + instrumentation)

Medians of 3 runs, ms after the user's message, fake Slack latency 150ms/call.

| | hi | factual | search | research | par-same-dm | par-own-dm | par-mention |
|---|---|---|---|---|---|---|---|
| first status | 1382 | 1380 | 1382 | 1387 | 1445 | 1445 | 1444 |
| first text | 3541 | 4064 | 5108 | 5609 | 3271 | 3301 | 3532 |
| turn end | 5515 | 6513 | 9685 | 6095 | 5341 | 5799 | 5418 |

Where the time goes (hi):

| phase | ms | note |
|---|---|---|
| debounce | 26 → 1040 | 1s idle window (+~15ms BullMQ delayed-job latency) |
| debounce → turn claimed | 1040 → 1073 | two queue hops, redundant inbox-push transaction |
| status | 1073 → 1382 | awaited: `agents.sessions.setStatus` then `assistant.threads.setStatus`, serial |
| context | 1385 → 1557 | ~160ms is `conversations.replies` backfill of a brand-new DM thread |
| model TTFT | 1557 → 3105 | ~1.2–1.5s to the first chunk (reasoning tokens: 0) |
| first stream flush | 3106 → 3511 | 300ms flush timer, often a second one (first delta has no text yet), then `chat.startStream` |
| wrap-up model call | 3891 → 5196 | after the reply-only step, a second model call that just ends the turn (~1.3s) |
| status clear | 5196 → 5515 | two serial Slack calls |

Parallel: 8 simultaneous threads (same DM channel, separate DMs, channel mentions) all get first text within
~0.3s of the single-thread numbers; nothing serialises at this load.

## After

Medians, same setup (5 runs; `search`/`ship` single-search numbers from a 3-run bench at 30ed70e, see note).

| ms after message | hi | factual | search (1 slack_search) | ship (1 slack_search) | research | par-same-dm | par-own-dm | par-mention |
|---|---|---|---|---|---|---|---|---|
| first status | 1382 → **184** | 1380 → **191** | 1382 → **174** | – → **183** | 1387 → **187** | 1445 → **196** | 1445 → **196** | 1444 → **196** |
| first text | 3541 → **1882** | 4064 → **1942** | 5108 → **3529** | – → **3521** | 5609 → **4613** | 3271 → **1954** | 3301 → **2022** | 3532 → **2117** |
| turn end | 5515 → **2647** | 6513 → **2953** | 9685 → **4801** | – → **4316** | 6095 → **5121** | 5341 → **2853** | 5799 → **2993** | 5418 → **3083** |

Note: with the later front-prompt change ("look it up") the model often delegates the `search`/`ship` questions
(slack_search → spawn → ack) instead of answering after one search; those runs show the ack at ~4.3s (`search`) /
~7s (`ship`, three model steps). That's model behaviour, not pipeline time.

Where the time goes now (hi): intake 15 → status visible 184 (two status calls in parallel) · debounce window
300 → model request ~400 · model TTFT ~1.2s → first reply text ~1.68s · stream open (one Slack call) → first
text ~1.88s · reply streaming → stream stopped ~2.3s · status clear (two serial Slack calls) → turn end ~2.65s.

Parallel (8 and 16 simultaneous threads, incl. 3 in one DM channel and research DMs spawning subagents): every
thread's first text is within ~0.1s of the single-thread number; subagent runs start ~10ms after spawn.

### What changed

| change | effect (hi) |
|---|---|
| Status set at intake for DMs/mentions (fire-and-forget, both calls in parallel), adopted by the turn; turn-start status never blocks the model | first status 1.38s → 0.18s; −0.3s before the model call |
| Debounce window 300ms for DMs, mentions, answers to the bot and partner follow-ups (two-party, the bot's latest conversation partner; these go through the gate at a low threshold since round 3), stop; 1s for other gated messages, 3s while subagents run | −0.7s |
| Debounce fired by an in-process timer (delayed job = crash-safe backup, +1.5s) | −0–100ms (Redis expires blocking timeouts on its 10Hz cron) |
| No conversations.replies backfill when the thread's parent is the turn's own message; channel-context reads in parallel | −1 Slack round trip (DMs); mentions −1 |
| ~~Loop ends after a reply-only step (heuristic)~~ replaced: the model calls `end_turn`, usually in the same step as its reply, so the turn still ends without a wrap-up model call | turn end −1.3 s when the model ends in the reply step |
| A delivered `reply` / `react` ends the turn by code (`src/agent/turn-end.ts`) unless `continue_turn` or a non-terminal call in the same step: prod showed 154/154 turns as `[["reply"],["end_turn"]]`, i.e. the model did not call `end_turn` in the reply step | turn end −~1.9 s (one model step) |
| First stream flush as soon as ~8 chars are there (80ms cap), then 250ms coalescing | first text −0.2–0.4s |
| Redundant inbox-push transaction skipped in debounce fire | −~10ms |
| `conversations.info` prefetched at intake (fire-and-forget, during the debounce window; one in-flight lookup per channel) | prod: −~250ms context on a cache miss (first message after 10 quiet minutes; `ctx_conversation` p90 was ~250ms) |
| Reply stream opened (empty `chat.startStream`) when the `reply` call begins; the first text is appended | see below; bench `hi` first text 1980 → 1950 |
| Per-channel Slack limiter only counts message-creating calls; Postgres pool 10 → 20 | headroom for many threads in one DM channel |
| Subagents: card shows "Researching…" and elapsed time for long steps; Luna subagents at reasoning effort low (since raised to medium for accuracy, see below) | lookup run 15s → 6s; broad research 84s → 36s (one run 186s with more fetch steps) |

### Early reply stream (2026-11-20)

`chat.startStream` used to wait for the first reply text. Now the reply tool's input start opens an empty stream
(no chunks; Slack's own SDKs start streams empty too, but its docs don't say which mode an empty start locks), and the
first flush sends its text with `chat.appendStream`. One Slack round trip still follows the first text either way, so
the gain is `min(text gap, startStream) − appendStream`, where the text gap is `first_tool_input → first_reply_text`.
Prod (7 days): startStream p50 384ms / p90 451ms; appendStream (into an adopted activity message) p50 255ms / p90
392ms; text gap median ~270ms, sometimes ~600ms. So first text comes ~15ms earlier at the median gap and ~130ms
earlier for slow first words. Bench `hi` (5 runs, every fake call 150ms): first text 1980 → 1950, turn end unchanged.
If Slack refuses an empty start or chunks after one, early streams switch off for the process
(`earlyStream.enabled`), and a reply that ends up posted, dropped, stopped or never executed deletes the empty stream.

### Evaluated, not changed

- **Front reasoning effort** (the `front` slot's `effort`; changed `none` → `low`): in real Slack turns even 29–59
  reasoning tokens took ~4.0–4.3s to the first token vs ~1.2–1.5s without. `none` was kept at first because `low`
  sometimes ended the turn with plain text instead of calling `reply` (5 of 40 eval answers got the "couldn't come
  up with a reply" fallback). Fixed: every front step must call a tool (`toolChoice: 'required'`), and a step that
  still ends with plain text gets one nudge step (send it with `reply` or `end_turn`), so the front now runs at
  `low`. Probe with a tiny prompt and one tool: 0.8–1.1s, so the 8k-token prompt (98% cached) costs ~0.2s at most;
  not worth trimming tool descriptions.
- **Subagent reasoning effort** (the `child` slot's `effort`; the exception here: changed `low` → `medium`):
  subagent-researched answers were ~86% correct at medium and high vs ~69% at low; high was slower and costlier
  with no gain.
- **Queue hops**: debounce → thread-run job pickup is ~1ms; not collapsed.
- **Slack client overhead**: rate limiter (Redis Lua) + idempotency insert/update add ~15ms per keyed call
  (startStream measured 165ms at 150ms fake latency); left as is.
- **Child web search `max_results`** (measured with the old OpenRouter server tool): the first step is dominated by
  model reasoning over the search results (reasoning effort low halves it). Web search is now an Exa client tool
  (default 5 results, highlights only).

### Remaining bottlenecks

- Model TTFT (~1.2s per step on OpenRouter → gpt-6-luna), and one more full step per tool round trip
  (slack_search answers need two steps: ~3.5s to first text).
- Slack network: the bench assumes 150ms per call; on the critical path are the intake status (1 RTT, parallel),
  the first text's stream call (1 RTT: `chat.appendStream` into the early stream, else `chat.startStream`) and at the end `chat.stopStream` + two serial status-clear calls (3 RTT).
- Slack event delivery before ingress (outside our control; not in the bench).
