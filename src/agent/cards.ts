/**
 * Plan cards: one card per turn that did work (its own steps, card-steps.ts) or started runs, living in a reply
 * message of that turn (blocks: card, reply markdown, charts, buttons) — or, for runs, in a message of its own when the turn
 * didn't reply. One card per message. The message is a pure render of DB state
 * (card-render.ts); children write progress to the DB and call `scheduleCardRender`, which coalesces updates per
 * card to at most one per `limits.cardCoalesceMs` via a Redis flag + delayed `card-render` job. Updates always go
 * through `chat.update` (never a held-open stream).
 */
import { limits } from '../config.js';
import { sql } from '../db/index.js';
import { appendEvent, parseThreadId, threadTsArg } from '../core/events.js';
import { enqueue, QUEUE } from '../core/queues.js';
import { redis } from '../core/redis.js';
import { slackCall, slackErrorCode } from '../core/slack.js';
import { log } from '../log.js';
import { renderCard, renderCardBlock, type CardRun, type CardState, type PlanBlock, type RunStatus } from './card-render.js';
import type { CardStep } from './card-steps.js';
import { buttonsBlock, buttonsFallbackText, buttonsOnlyBlock } from './reply-buttons.js';
import { buttonsForMessage, expireThreadButtons, toButtonsState, type ReplyButtonsRow } from './reply-buttons-store.js';
import { extrasForMessage } from './charts-store.js';
import { extrasFallback, footerBlock, hasExtras, replyBody, type ReplyExtras } from './rich-blocks.js';
import { MAX_FALLBACK_TEXT, MAX_MESSAGE_BLOCKS } from './slack-markdown.js';
import { neutralizeBroadcasts } from '../pipeline/guidelines.js';
import { requestCodeChannelStatus } from '../features/code-channels/status.js';

export interface CardRow {
  id: number;
  threadId: string;
  turnId: number | null;
  channelId: string;
  messageTs: string | null;
  title: string | null;
  frozen: boolean;
  synthesized: boolean;
  /** Set when the card lives in the turn's reply message (message_ts is then the reply's ts). */
  replyText: string | null;
  /** The turn's own steps (lookups), see card-steps.ts. */
  steps: CardStep[];
  /** Loaded alongside (not a column): the quick-reply buttons of the reply the card lives in. */
  buttons?: ReplyButtonsRow | null;
  /** Loaded alongside (not a column): extra blocks posted on that reply. */
  extras?: ReplyExtras | null;
}

export async function loadCard(cardId: number): Promise<{ card: CardRow; runs: CardRun[] } | undefined> {
  const [card] = await sql<CardRow[]>`select * from cards where id = ${cardId}`;
  if (!card) return undefined;
  const rows = await sql<
    {
      id: number;
      title: string;
      status: RunStatus;
      isResume: boolean;
      details: string | null;
      steerNotes: string[];
      output: string | null;
      result: string | null;
      error: string | null;
      sources: { url: string; title?: string }[];
      startedAt: Date | null;
      finishedAt: Date | null;
    }[]
  >`select r.id, s.title, r.status, r.is_resume, r.details, r.steer_notes, r.output, r.result, r.error, r.sources,
      r.started_at, r.finished_at
    from runs r join subagents s on s.id = r.subagent_id where r.card_id = ${cardId} order by r.id`;
  const runs: CardRun[] = rows.map((r) => ({
    id: Number(r.id),
    subagentTitle: r.title,
    status: r.status,
    isResume: r.isResume,
    details: r.details,
    steerNotes: Array.isArray(r.steerNotes) ? r.steerNotes : [],
    output: r.output,
    result: r.result,
    error: r.error,
    sources: Array.isArray(r.sources) ? r.sources : [],
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
  }));
  const buttons = card.replyText != null ? await buttonsForMessage(card.channelId, card.messageTs) : undefined;
  const extras = card.replyText != null ? await extrasForMessage(card.channelId, card.messageTs) : null;
  return { card: { ...card, id: Number(card.id), steps: Array.isArray(card.steps) ? card.steps : [], buttons: buttons ?? null, extras }, runs };
}

/**
 * Get or create this turn's card row (not yet posted). A private (`!p`) turn's card is ephemeral: never posted or
 * rendered in Slack, and its results turn is private too (scheduler.requestTurn).
 */
export async function ensureTurnCard(opts: { threadId: string; turnId: number }): Promise<number> {
  const { channelId } = parseThreadId(opts.threadId);
  const [row] = await sql<{ id: number }[]>`
    insert into cards (thread_id, turn_id, channel_id, parent_card_id, ephemeral)
    values (${opts.threadId}, ${opts.turnId}, ${channelId},
      (select card_id from turns where id = ${opts.turnId} and kind = 'synthesis'),
      coalesce((select ephemeral from turns where id = ${opts.turnId}), false))
    on conflict (turn_id) where turn_id is not null do update set turn_id = excluded.turn_id
    returning id`;
  return Number(row!.id);
}

/** A private (`!p`) turn's card: never shown in Slack. */
export async function isEphemeralCard(cardId: number): Promise<boolean> {
  const [row] = await sql<{ ephemeral: boolean }[]>`select ephemeral from cards where id = ${cardId}`;
  return Boolean(row?.ephemeral);
}

/** The turn's last delivered reply, which the card attaches to. */
export interface ReplyRef {
  ts: string;
  text: string;
  /** Delivered via chat.startStream/stopStream. */
  streamed: boolean;
  /** Extra blocks on that reply, so attaching the card doesn't drop them. */
  extras?: ReplyExtras | null;
}

/** This turn's card, if it has one. */
export async function turnCardId(turnId: number): Promise<number | null> {
  const [row] = await sql<{ id: number }[]>`select id from cards where turn_id = ${turnId}`;
  return row ? Number(row.id) : null;
}

/** Record the turn's steps on its card. */
export async function saveCardSteps(cardId: number, steps: CardStep[]): Promise<void> {
  await sql`update cards set steps = ${sql.json(steps as any)} where id = ${cardId}`;
}

/**
 * The card block for a reply message that is about to carry it (the reply's final layout or its post): null when
 * the card has nothing to show yet or already lives in another message.
 */
export async function cardBlockFor(cardId: number): Promise<PlanBlock | null> {
  if (await isEphemeralCard(cardId)) return null;
  const loaded = await loadCard(cardId);
  if (!loaded || loaded.card.messageTs || (!loaded.runs.length && !loaded.card.steps.length)) return null;
  return renderCardBlock(toState(loaded.card), loaded.runs);
}

/** The card now lives in this reply message (rendered with it): later renders keep [card, reply, buttons]. */
export async function attachCard(cardId: number, ts: string, text: string): Promise<void> {
  await sql`update cards set message_ts = ${ts}, reply_text = ${text} where id = ${cardId} and message_ts is null`;
  const [card] = await sql<{ threadId: string }[]>`select thread_id from cards where id = ${cardId}`;
  if (card) await appendEvent(card.threadId, 'card_posted', 'bot', { cardId, ts, attachedToReply: true, withReply: true }).catch(() => {});
}

/**
 * Show the card once the turn is over. Already in a reply message (attached when the reply went out): re-render it
 * with the final state. Otherwise attach it to the turn's last reply (chat.update of that message: [card, reply
 * markdown, buttons]); runs without a reply (or a reply that can't take it) get a message of their own. A card with
 * only steps is never posted alone.
 */
export async function postCard(cardId: number, reply?: ReplyRef | null): Promise<void> {
  if (await isEphemeralCard(cardId)) return;
  const loaded = await loadCard(cardId);
  if (!loaded) return;
  if (loaded.card.messageTs) {
    await renderCardNow(cardId);
    return;
  }
  const { card, runs } = loaded;
  if (!runs.length && (!card.steps.length || !reply)) return;
  if (reply) {
    const buttons = await buttonsForMessage(card.channelId, reply.ts).catch(() => undefined);
    const msg = renderCard({ ...toState(card), replyText: reply.text, buttons: buttons ? toButtonsState(buttons) : null, ...(hasExtras(reply.extras) ? { extras: reply.extras } : {}) }, runs);
    try {
      await editCardMessage({ channel: card.channelId, ts: reply.ts, text: msg.text, blocks: msg.blocks });
      await sql`update cards set message_ts = ${reply.ts}, reply_text = ${reply.text} where id = ${cardId} and message_ts is null`;
      await appendEvent(card.threadId, 'card_posted', 'bot', { cardId, ts: reply.ts, attachedToReply: true, streamed: reply.streamed, runs: runs.map((r) => r.id) });
      await scheduleCardRender(cardId);
      return;
    } catch (err) {
      const code = slackErrorCode(err) ?? String((err as any)?.message ?? err);
      log.warn({ cardId, replyTs: reply.ts, streamed: reply.streamed, code }, 'attaching plan card to the reply failed; posting it as its own message');
      await appendEvent(card.threadId, 'card_attach_failed', 'bot', { cardId, replyTs: reply.ts, streamed: reply.streamed, code }).catch(() => {});
      if (!runs.length) return; // steps only: not worth a message of its own
    }
  }
  const { threadTs } = parseThreadId(card.threadId);
  const msg = renderCard(toState(card), runs);
  const res = await slackCall<any>(
    'chat.postMessage',
    { channel: card.channelId, ...threadTsArg(threadTs), text: msg.text, blocks: msg.blocks, unfurl_links: false },
    { idempotencyKey: `card:${cardId}` },
  );
  const ts = res.ts ?? res.message?.ts;
  if (!ts) return;
  await sql`update cards set message_ts = ${ts} where id = ${cardId} and message_ts is null`;
  await appendEvent(card.threadId, 'card_posted', 'bot', { cardId, ts, runs: runs.map((r) => r.id) });
  // State may have moved on while posting; make sure the latest state lands.
  await scheduleCardRender(cardId);
}

/**
 * chat.update of a card message, retried briefly while Slack still counts a just-stopped stream as streaming
 * (`streaming_state_conflict`). Throws the last error.
 */
async function editCardMessage(args: Record<string, unknown>): Promise<void> {
  for (const delay of [300, 1000, -1]) {
    try {
      await slackCall('chat.update', args);
      return;
    } catch (err) {
      if (delay < 0 || slackErrorCode(err) !== 'streaming_state_conflict') throw err;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

const pendingKey = (id: number) => `card:pending:${id}`;
const lastKey = (id: number) => `card:last:${id}`;
const lockKey = (id: number) => `card:lock:${id}`;

/** Coalesced re-render: at most one chat.update per card per `limits.cardCoalesceMs`, always the latest state. */
export async function scheduleCardRender(cardId: number | null | undefined): Promise<void> {
  if (!cardId) return;
  try {
    const set = await redis.set(pendingKey(cardId), '1', 'PX', 60_000, 'NX');
    if (!set) return; // a render is already scheduled and will read the latest state
    const last = Number(await redis.get(lastKey(cardId))) || 0;
    const delay = Math.max(0, last + limits.cardCoalesceMs - Date.now());
    await enqueue(QUEUE.cardRender, { cardId }, { delay });
  } catch (err) {
    log.warn({ err, cardId }, 'scheduleCardRender failed');
  }
}

/** Processor for `card-render` jobs. */
export async function processCardRender(cardId: number): Promise<void> {
  await redis.del(pendingKey(cardId));
  await renderCardNow(cardId);
}

/** Render immediately under a per-card lock (so two workers never apply updates out of order). */
export async function renderCardNow(cardId: number): Promise<void> {
  const token = Math.random().toString(36).slice(2);
  const got = await redis.set(lockKey(cardId), token, 'PX', 15_000, 'NX');
  if (!got) {
    // Someone is rendering right now; make sure another render follows theirs.
    await scheduleCardRender(cardId);
    return;
  }
  try {
    await redis.set(lastKey(cardId), String(Date.now()), 'PX', 60_000);
    const loaded = await loadCard(cardId);
    // Runs in a code channel also show on its Status tab (coalesced per channel; a no-op elsewhere).
    if (loaded) void requestCodeChannelStatus(loaded.card.channelId);
    if (!loaded || !loaded.card.messageTs) return; // not posted yet: posting renders the latest state
    const msg = renderCard(toState(loaded.card), loaded.runs);
    await editCardMessage({ channel: loaded.card.channelId, ts: loaded.card.messageTs, text: msg.text, blocks: msg.blocks });
  } catch (err) {
    log.warn({ err, cardId }, 'card render failed');
  } finally {
    // Release only our own lock.
    await redis.eval(`if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`, 1, lockKey(cardId), token);
  }
}

/**
 * Render a card's message now with `replyText` instead of the stored reply text (edit_message), the fallback text
 * passed through `fallback`. Throws Slack's error; the caller stores the text once it went out (then a scheduled
 * render, from the DB, settles any render that raced this one).
 */
export async function renderCardWithReplyText(cardId: number, replyText: string, fallback: (text: string) => string): Promise<void> {
  const loaded = await loadCard(cardId);
  if (!loaded?.card.messageTs) throw new Error('card has no message');
  const msg = renderCard({ ...toState(loaded.card), replyText }, loaded.runs);
  await editCardMessage({ channel: loaded.card.channelId, ts: loaded.card.messageTs, text: fallback(msg.text), blocks: msg.blocks });
}

/** Freeze a card after its synthesis: finished for good (its background title follows, src/agent/titles.ts). */
export async function freezeCard(cardId: number): Promise<void> {
  await sql`update cards set frozen = true where id = ${cardId}`;
  await renderCardNow(cardId);
}

function toState(card: CardRow): CardState {
  return { id: card.id, title: card.title, frozen: card.frozen, replyText: card.replyText ?? null, buttons: card.buttons ? toButtonsState(card.buttons) : null, extras: hasExtras(card.extras) ? card.extras : null, steps: card.steps };
}

/**
 * Re-render a reply message that carries quick-reply buttons from DB state (after a press): through the plan card
 * when one lives in that message (keeps the plan), else as [reply markdown, buttons / pressed note].
 */
export async function rerenderButtonsMessage(row: ReplyButtonsRow): Promise<void> {
  if (!row.messageTs) return;
  const [card] = await sql<{ id: number }[]>`
    select id from cards where channel_id = ${row.channelId} and message_ts = ${row.messageTs} and reply_text is not null order by id desc limit 1`;
  if (card) {
    await renderCardNow(Number(card.id));
    return;
  }
  const state = toButtonsState(row);
  const extras = await extrasForMessage(row.channelId, row.messageTs);
  const body = row.replyText != null ? replyBody(row.replyText, extras, { maxBlocks: MAX_MESSAGE_BLOCKS - 1 - footerBlock(extras).length, idPrefix: '', buttons: buttonsBlock(state) }) : [buttonsOnlyBlock(state)];
  const text = row.replyText != null ? neutralizeBroadcasts(extrasFallback(row.replyText, extras, MAX_FALLBACK_TEXT)) : buttonsFallbackText(state);
  await slackCall('chat.update', { channel: row.channelId, ts: row.messageTs, text, blocks: [...body, ...(row.replyText != null ? footerBlock(extras) : [])] });
}

/**
 * The bot answered a newer message in the thread (turn `turnId`): earlier replies' unpressed quick-reply buttons are
 * stale, so they're retired and their messages re-rendered without them. Never throws.
 */
export async function retireOldButtons(threadId: string, turnId: number): Promise<void> {
  try {
    const rows = await expireThreadButtons(threadId, turnId);
    for (const row of rows) {
      await rerenderButtonsMessage(row).catch((err) => log.warn({ err, code: slackErrorCode(err), buttonsId: row.id }, 'hiding old reply buttons failed'));
    }
  } catch (err) {
    log.warn({ err, threadId }, 'retiring old reply buttons failed');
  }
}
