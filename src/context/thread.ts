// OWNER: tools/context module.
/**
 * Thread context for front-agent turns. Format (see format.ts): one message per line, prefixed with its ts:
 *   [1727950000.123456] <@U123|Ingo>: text [file file_k3x9q2mf7a: screenshot.png, image, from <@U123|Ingo> — "Grafana panel"]
 *   [42 earlier replies not shown]
 *   [1727950100.000200] [bot] Smasnug (you): …
 * Tell the model in the system prompt that the bracketed number is the message ts (for react / read_thread).
 */
import { actionTools, parseButtonOutcome, parseButtonResponse } from '../agent/reply-buttons.js';
import { limits, env } from '../config.js';
import { sql } from '../db/index.js';
import { getBotIdentity } from '../core/slack.js';
import { isCodeChannelRoot, parseThreadId } from '../core/events.js';
import { codeChannelsEnabled } from '../features/code-channels/settings.js';
import { isCodeChannel } from '../features/code-channels/store.js';
import type { StoredMessage } from '../core/types.js';
import { log } from '../log.js';
import type { TurnTiming } from '../core/timing.js';
import { authorLabel, compareTs, formatMessages, formatThread, mentionedIn, mentionsMostRecentFirst, peopleIn, userIdsIn, type FormatEnv, type RenderMsg } from './format.js';
import { estimateRenderedChars } from '../tools/paging.js';
import { loadThreadSummary, requestThreadSummary } from './summary.js';
import { planHistoryWindow, type HistoryWindow } from './window.js';
import { wantsChannelBackground } from './channel-background.js';
import { registerSlackFiles } from '../files/store.js';
import { fetchConversationHistory, fetchHistoryAfter, fetchHistoryBefore, fetchReplies, fromStored, storeMessages } from './slack-messages.js';
import { peopleNote } from './people.js';
import { getUserInfos, namesOf, type UserInfo } from './users.js';

export interface RenderedThreadContext {
  /**
   * Parent + the newest replies that fit the history budget (window.ts; with `[k earlier replies not shown…]` saying
   * how much of that the summary covers), author-labelled, truncated, file/image placeholders.
   */
  history: string;
  /** Rolling summary of the replies not shown (summary.ts), when it covers any of them. */
  summary?: string;
  /**
   * ~5 channel messages around the thread parent. Empty for DMs, and in threads past a few replies unless the new
   * message points at something (channel-background.ts).
   */
  channelContext: string;
  /** The turn's new messages rendered the same way. */
  newMessages: string;
  /**
   * Who the turn involves, most relevant first, unique: people @mentioned in the new messages, the authors of the
   * shown thread messages + new messages (bots excluded), people mentioned earlier in the shown thread, then anyone
   * only the thread summary names. Mentioned ids can be bots: the renderer leaves those out.
   */
  participantIds?: string[];
  /**
   * Facts about the thread itself (renderThreadFacts): who started it and when, how many replies it has in total
   * (the history shows only a window), and whether the turn's message starts it (a fresh top-level message).
   */
  threadFacts?: string;
}

/** `Monday 2026-10-05 14:02 UTC` for a Slack ts. */
export function tsToUtc(ts: string): string {
  const d = new Date(Math.round(Number(ts) * 1000));
  if (Number.isNaN(d.getTime())) return ts;
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long' }).format(d);
  return `${weekday} ${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} UTC`;
}

/**
 * The <thread> body (pure). `fresh`: the turn's message is the thread's first message (a new top-level message or a
 * new DM conversation). Otherwise who started the thread, when, and how many replies it has against how many are
 * shown (<thread_history> + <new_messages>); `inThread`: the turn has new messages, all replies in the thread.
 */
export function renderThreadFacts(f: { fresh: boolean; inThread?: boolean; starter?: string; startedTs: string; replies: number; shownReplies: number; codeChannel?: boolean }): string {
  if (f.codeChannel) {
    // A code channel's conversation (root `0`): the channel's top-level messages, no root message.
    const shown = f.shownReplies < f.replies ? ` (only the newest ${f.shownReplies} are shown here)` : '';
    return `This is a code channel: a Slack channel made for one session with you, whose top-level messages form this one conversation (threads under them are separate). ${f.replies} ${f.replies === 1 ? 'message' : 'messages'} so far${shown}.`;
  }
  if (f.fresh) return 'The message you are responding to is a new top-level message: it starts this thread.';
  const by = f.starter ? `Started by ${f.starter} on ${tsToUtc(f.startedTs)}` : `Started on ${tsToUtc(f.startedTs)}`;
  const shown = f.shownReplies < f.replies ? ` (only the newest ${f.shownReplies} are shown here)` : '';
  return `${by}; ${f.replies} ${f.replies === 1 ? 'reply' : 'replies'} so far${shown}.${f.inThread ? ' The new messages are replies in this thread.' : ''}`;
}

const CHANNEL_BEFORE = Math.max(1, limits.contextChannelMessages - 2);
const CHANNEL_AFTER = limits.contextChannelMessages - CHANNEL_BEFORE;
const HISTORY_CHARS = limits.messageTruncateTokens * 4;
const CHANNEL_CHARS = limits.channelMessageTruncateTokens * 4;
const NEW_CHARS = limits.newMessageTruncateTokens * 4;
const READ_CHARS = limits.readMessageTruncateTokens * 4;
const HISTORY_BUDGET_CHARS = limits.historyTokens * 4;

interface ThreadRow {
  id: string;
  channelId: string;
  threadTs: string;
  isDm: boolean;
  backfilled: boolean;
}

/** Make sure the threads row exists (the pipeline normally creates it first). */
export async function ensureThread(threadId: string): Promise<ThreadRow> {
  const { channelId, threadTs } = parseThreadId(threadId);
  const isDm = channelId.startsWith('D');
  await sql`insert into threads (id, channel_id, thread_ts, is_dm) values (${threadId}, ${channelId}, ${threadTs}, ${isDm})
    on conflict (id) do nothing`;
  const [row] = await sql<ThreadRow[]>`select id, channel_id, thread_ts, is_dm, backfilled from threads where id = ${threadId}`;
  return row!;
}

/**
 * Pull the thread (and channel context around its parent) from Slack into `messages`, once per thread. All Slack
 * reads run in parallel. `rootIsNew`: the thread's parent is one of the turn's new messages (a fresh DM or a
 * top-level mention), which the pipeline already stored, so there are no replies to fetch.
 */
export async function backfillThread(thread: ThreadRow, opts: { rootIsNew?: boolean } = {}): Promise<void> {
  if (thread.backfilled) return;
  if (isCodeChannelRoot(thread.threadTs)) return backfillCodeChannel(thread);
  const replies = opts.rootIsNew
    ? Promise.resolve()
    : fetchReplies(thread.channelId, thread.threadTs).then((r) => storeMessages(thread.channelId, thread.id, r));
  const channel = thread.isDm
    ? Promise.resolve()
    : Promise.all([
        // Over-fetch: joins/leaves are dropped when stored.
        fetchHistoryBefore(thread.channelId, { latest: thread.threadTs, limit: CHANNEL_BEFORE + 7 }),
        CHANNEL_AFTER > 0 ? fetchHistoryAfter(thread.channelId, thread.threadTs, CHANNEL_AFTER) : Promise.resolve([]),
      ])
        .then(([before, after]) => storeMessages(thread.channelId, null, [...before, ...after]))
        .catch((err) => log.warn({ err, threadId: thread.id }, 'channel context backfill failed'));
  const [r] = await Promise.allSettled([replies, channel]);
  if (r.status === 'rejected') {
    // Transient failures retry on the next turn; the context still renders from whatever is stored.
    log.warn({ err: r.reason, threadId: thread.id }, 'thread backfill failed');
    return;
  }
  await sql`update threads set backfilled = true where id = ${thread.id}`;
  thread.backfilled = true;
}

/** A code channel's conversation: its recent top-level messages (conversations.history, thread replies excluded). */
async function backfillCodeChannel(thread: ThreadRow): Promise<void> {
  try {
    const top = await fetchConversationHistory(thread.channelId, { maxMessages: limits.contextReplies + 50 });
    await storeMessages(thread.channelId, thread.id, top);
  } catch (err) {
    log.warn({ err, threadId: thread.id }, 'code channel backfill failed');
    return;
  }
  await sql`update threads set backfilled = true where id = ${thread.id}`;
  thread.backfilled = true;
}

async function loadThreadMessages(thread: ThreadRow): Promise<RenderMsg[]> {
  // The root by ts too: a group-ping message the bot answered in a new top-level thread is stored under that thread.
  const rows = await sql<StoredMessage[]>`select * from messages
    where (thread_id = ${thread.id} or (channel_id = ${thread.channelId} and ts = ${thread.threadTs})) and not deleted`;
  return withButtons(thread.id, rows.map(fromStored));
}

/**
 * Quick-reply buttons (table reply_buttons, written by the agent's reply tool / the press handler): the bot message
 * that offered them gets `buttons` (labels + who pressed what), the press itself (a stored synthetic message) is
 * marked `viaButton`.
 */
export async function withButtons(threadId: string, msgs: RenderMsg[]): Promise<RenderMsg[]> {
  if (!msgs.length) return msgs;
  const rows = await sql<{ messageTs: string | null; labels: string[]; pressedBy: string | null; pressedLabel: string | null; pressedMessageTs: string | null; responses: unknown; outcome: unknown; expiredAt: Date | null }[]>`
    select message_ts, labels, pressed_by, pressed_label, pressed_message_ts, responses, outcome, expired_at from reply_buttons
    where thread_id = ${threadId} and message_ts is not null order by id`;
  if (!rows.length) return msgs;
  const offered = new Map(rows.map((r) => [r.messageTs!, r]));
  const presses = new Set(rows.map((r) => r.pressedMessageTs).filter(Boolean));
  return msgs.map((m) => {
    const b = offered.get(m.ts);
    const actions = Array.isArray(b?.responses)
      ? b.responses.map((raw) => {
          const r = parseButtonResponse(raw);
          return r?.kind === 'action' ? actionTools(r) : null;
        })
      : undefined;
    const outcome = b ? parseButtonOutcome(b.outcome) : null;
    const out = b
      ? { ...m, buttons: { labels: Array.isArray(b.labels) ? b.labels : [], pressedBy: b.pressedBy, pressedLabel: b.pressedLabel, ...(actions?.some(Boolean) ? { actions } : {}), ...(outcome ? { outcome } : {}), ...(b.expiredAt && !b.pressedBy ? { retired: true } : {}) } }
      : m;
    return presses.has(m.ts) && !m.botId ? { ...out, viaButton: true } : out;
  });
}

/**
 * Top-level channel messages near the parent (stored by backfill or by the pipeline). In a code channel those are
 * stored under the channel's conversation (`${channel}:0`), so they count too.
 */
async function loadChannelContext(thread: ThreadRow): Promise<RenderMsg[]> {
  const parentS = Number(thread.threadTs.split('.')[0]);
  const lo = String(parentS - 86400);
  const hi = String(parentS + 86400);
  const rows = await sql<StoredMessage[]>`
    select * from messages
    where channel_id = ${thread.channelId} and not deleted and ts <> ${thread.threadTs}
      and (thread_id is null or thread_id = channel_id || ':' || ts or thread_id = channel_id || ':0')
      and ts::numeric between ${lo}::numeric and ${hi}::numeric`;
  const msgs = rows.map(fromStored).sort((a, b) => compareTs(a.ts, b.ts));
  const before = msgs.filter((m) => compareTs(m.ts, thread.threadTs) < 0).slice(-CHANNEL_BEFORE);
  const after = msgs.filter((m) => compareTs(m.ts, thread.threadTs) > 0).slice(0, CHANNEL_AFTER);
  return [...before, ...after];
}

/** Build the FormatEnv for a set of messages: user names, file ids (registered now), bot identity. `people`: the profiles behind the names. */
export async function formatEnvFor(threadId: string, msgs: RenderMsg[], maxChars = HISTORY_CHARS): Promise<FormatEnv & { people: Map<string, UserInfo> }> {
  const [people, files, self] = await Promise.all([
    getUserInfos(userIdsIn(msgs)),
    registerSlackFiles(threadId, msgs),
    getBotIdentity().catch(() => undefined),
  ]);
  return { names: namesOf(people), files, self: { ...self, name: env.BOT_DISPLAY_NAME }, maxChars, people };
}

/**
 * Render a thread for a front-agent turn. Backfills from conversations.replies on first use of a thread
 * (threads.backfilled), and registers the shown messages' Slack files in the file store (stable `file_…` ids).
 */
export async function renderThreadContext(threadId: string, opts: { newMessageTs: string[]; timing?: TurnTiming }): Promise<RenderedThreadContext> {
  const span = <T,>(name: string, fn: () => Promise<T>) => (opts.timing ? opts.timing.span(name, fn) : fn());
  const thread = await span('ctx_ensure_thread', () => ensureThread(threadId));
  await span('ctx_backfill', () => backfillThread(thread, { rootIsNew: opts.newMessageTs.includes(thread.threadTs) }));

  const [all, summary] = await Promise.all([
    span('ctx_load_thread', () => loadThreadMessages(thread)),
    span('ctx_summary', () => loadThreadSummary(threadId)).catch((err) => (log.warn({ err, threadId }, 'loadThreadSummary failed'), null)),
  ]);
  const newSet = new Set(opts.newMessageTs);
  // New messages may live outside the thread rows (e.g. a top-level DM message) — load them by ts too.
  const newMsgs = opts.newMessageTs.length ? await span('ctx_load_new', () => loadByTs(thread.channelId, opts.newMessageTs).then((m) => withButtons(threadId, m))) : [];
  const newest = newMsgs.reduce<string | undefined>((acc, m) => (!acc || compareTs(m.ts, acc) > 0 ? m.ts : acc), undefined);
  // History = everything before the turn's newest message, minus the new messages themselves. Anything newer
  // arrives via the inbox (renderMessages), so it would be duplicated here.
  const history = all.filter((m) => !newSet.has(m.ts) && (!newest || compareTs(m.ts, newest) < 0 || m.ts === thread.threadTs));
  const win = planHistoryWindow(history, thread.threadTs, {
    coveredTs: summary?.coveredTs,
    maxChars: HISTORY_BUDGET_CHARS,
    maxCount: limits.contextReplies,
    size: (m) => estimateRenderedChars(m, HISTORY_CHARS),
    compactAt: limits.threadSummaryCompactAt,
    keepFraction: limits.threadSummaryKeep,
  });
  // Background summary update; never blocks the turn (the job is idempotent per target).
  if (win.compactTo) requestThreadSummary(threadId, win.compactTo).catch((err) => log.warn({ err, threadId }, 'thread summary enqueue failed'));
  const codeChannelRoot = isCodeChannelRoot(thread.threadTs);
  // A thread under a code channel's message: the channel conversation is always its background.
  // Only while the feature is on (no lookup per turn otherwise; a switched-off feature changes nothing here).
  const codeChannelThread =
    !thread.isDm && !codeChannelRoot && (await codeChannelsEnabled()) && (await isCodeChannel(thread.channelId).catch(() => false));
  const background =
    !thread.isDm &&
    !codeChannelRoot &&
    (codeChannelThread ||
    wantsChannelBackground({
      priorReplies: history.filter((m) => m.ts !== thread.threadTs && !m.deleted).length,
      newMessages: newMsgs.filter((m) => !m.deleted).map((m) => ({ text: m.text ?? '', hasFiles: (m.files ?? []).length > 0 })),
      maxReplies: limits.channelBackgroundMaxReplies,
    }));
  const channelMsgs = background ? await span('ctx_channel', () => loadChannelContext(thread)) : [];

  const shown = [...(win.parent ? [win.parent] : []), ...win.replies, ...newMsgs, ...channelMsgs];
  const fenv = await span('ctx_format_env', () => formatEnvFor(threadId, shown));
  const sel = fitRendered(win, fenv);
  const root = all.find((m) => m.ts === thread.threadTs);
  const replies = all.filter((m) => m.ts !== thread.threadTs && !m.deleted).length;
  const threadFacts = renderThreadFacts({
    fresh: newSet.has(thread.threadTs),
    inThread: newMsgs.length > 0,
    ...(root && !root.deleted ? { starter: authorLabel(root, fenv) } : {}),
    startedTs: thread.threadTs,
    replies,
    shownReplies: sel.replies.length + newMsgs.filter((m) => m.ts !== thread.threadTs && !m.deleted).length,
    codeChannel: codeChannelRoot,
  });
  const shownSummary = summary && sel.summarised > 0 ? summary.summary : undefined;
  const conversation = [...(sel.parent ? [sel.parent] : []), ...sel.replies, ...newMsgs];
  return {
    threadFacts,
    history: formatThread(sel, fenv),
    ...(shownSummary ? { summary: shownSummary } : {}),
    channelContext: formatMessages(channelMsgs, { ...fenv, maxChars: CHANNEL_CHARS }),
    newMessages: formatMessages(newMsgs, { ...fenv, maxChars: NEW_CHARS }),
    participantIds: [
      ...new Set([
        ...mentionsMostRecentFirst(newMsgs),
        ...peopleIn(conversation),
        ...mentionedIn(shownSummary ?? ''),
      ]),
    ],
  };
}

/**
 * The window is planned on estimated sizes; if the real rendering is still over the budget, drop the oldest shown
 * replies (counted as omitted and not yet summarised), so the section never needs clipping and the omitted note
 * stays exact.
 */
function fitRendered(win: HistoryWindow, fenv: FormatEnv): HistoryWindow {
  let sel = win;
  while (sel.replies.length > 1 && formatThread(sel, fenv).length > HISTORY_BUDGET_CHARS) {
    sel = { ...sel, replies: sel.replies.slice(1), omitted: sel.omitted + 1, unsummarised: sel.unsummarised + 1 };
  }
  return sel;
}

async function loadByTs(channelId: string, ts: string[]): Promise<RenderMsg[]> {
  if (!ts.length) return [];
  const rows = await sql<StoredMessage[]>`select * from messages where channel_id = ${channelId} and ts in ${sql(ts)} and not deleted`;
  return rows.map(fromStored);
}

/** Render specific messages (e.g. inbox messages injected mid-turn) in the same format. */
export async function renderMessages(threadId: string, ts: string[]): Promise<string> {
  const { channelId } = parseThreadId(threadId);
  await ensureThread(threadId);
  const msgs = await withButtons(threadId, await loadByTs(channelId, ts));
  const fenv = await formatEnvFor(threadId, msgs, NEW_CHARS);
  return formatMessages(msgs, fenv);
}

/** Render raw Slack API messages (read_thread / read_channel) in the context format, then who they involve; registers their files. */
export async function renderRawMessages(threadId: string, msgs: RenderMsg[]): Promise<string> {
  await ensureThread(threadId);
  const fenv = await formatEnvFor(threadId, msgs, READ_CHARS);
  const body = formatMessages(msgs, fenv);
  return `${body}${peopleNote(peopleIn(msgs, body), fenv.people)}`;
}
