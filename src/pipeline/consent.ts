/**
 * Privacy consent in the pipeline (policy + store: src/features/privacy.ts). A DM or mention from a user who has never
 * agreed to the policy doesn't start a turn: the message is held (`privacy_held`) and the user gets an
 * ephemeral prompt (at most one per conversation per PROMPT_THROTTLE_S). "I agree" records the agreement and replays
 * the held messages (those under HOLD_REPLAY_MS old) as if they had just arrived. Other batch reasons (gated
 * follow-ups, answers to the bot) from such users are dropped silently. Their messages are still stored as context.
 * A held message deleted (or edited to `##`) in Slack is dropped (intake calls dropHeldMessage).
 * Someone who agreed to an earlier version goes ahead, and gets a one-off "policy updated" ephemeral (noticePolicyUpdate).
 * App Home's withdraw button (handlePrivacyWithdraw) deletes their consent and stored data.
 */
import type { ActionContext } from '../core/actions.js';
import { getBotIdentity, slackCall } from '../core/slack.js';
import { redis } from '../core/redis.js';
import { sql } from '../db/index.js';
import { log } from '../log.js';
import { claimNotice, forgetConsent, hasAgreed, privacyPolicy, PROMPT_TEXT, promptBlocks, recordAgreement, UPDATED_TEXT, updatedBlocks } from '../features/privacy.js';
import { ephemeral, respond } from '../features/util.js';
import { publishHome } from '../features/home.js';
import { forgetUserCodeChannelData, isCodeChannel } from '../features/code-channels/store.js';
import { deleteAllFacts } from '../features/memory/store.js';
import { deleteFilesOwnedBy } from '../files/large.js';
import { applyDelete } from './store.js';
import { removeFromBatch } from './debounce.js';
import { removeMessageFromTurns } from './scheduler.js';
import { requestThreadStop } from './stop.js';
import { addToBatch } from './debounce.js';
import { startPrivateTurn } from './private-intake.js';
import { isEphemeralRequest } from './guidelines.js';
import { parseThreadId } from '../core/events.js';
import { redirectGroupPing } from './guideline-actions.js';
import type { BatchReason } from './rules.js';
import { showIntakeStatus } from './session-status.js';
import type { SlackMessage } from './store.js';
import { deleteAllVaultData } from '../features/vault/store.js';
import { deleteConnectorData } from '../features/connectors/settings.js';
import { cancelSubagent } from '../agent/subagents.js';

const PROMPT_THROTTLE_S = 10 * 60;
export const HOLD_REPLAY_MS = 60 * 60 * 1000;
const CLAIM_STALE_S = 5 * 60;

/** What to replay after agreement: a debounce batch entry, or a group ping still to be redirected. */
export type HeldItem =
  | { kind: 'batch'; threadId: string; ts: string; reason: BatchReason }
  /** A private (`!p`) request: its own private turn (private-intake.ts). */
  | { kind: 'private'; threadId: string; ts: string }
  | { kind: 'redirect'; event: SlackMessage & { channel: string; user: string } };

/**
 * Hold `item` (if any) and prompt the user, in `promptThreadTs`'s thread or at the channel / DM root. The prompt is
 * keyed on the triggering message, and repeated in the same `conversation` (a thread id, or a DM channel, whose
 * top-level messages each start a thread) at most once per PROMPT_THROTTLE_S.
 */
export async function holdForConsent(opts: {
  userId: string;
  channelId: string;
  conversation: string;
  promptThreadTs?: string;
  messageTs: string;
  item?: HeldItem;
}): Promise<void> {
  const { userId, channelId, conversation, promptThreadTs, messageTs, item } = opts;
  if (item) {
    await sql`insert into privacy_held (user_id, item) values (${userId}, ${sql.json(item as any)})`;
    // They may have agreed (on another worker) between the caller's check and this insert: that replay ran before
    // the row existed, so replay it now instead of leaving it held forever.
    if (await hasAgreed(userId)) {
      await replayHeld(userId);
      return;
    }
  }
  log.info({ userId, channelId, held: item?.kind ?? null }, 'privacy consent needed');
  const first = await redis.set(`privacy:prompted:${userId}:${conversation}`, '1', 'EX', PROMPT_THROTTLE_S, 'NX');
  if (!first) return;
  await slackCall(
    'chat.postEphemeral',
    { channel: channelId, user: userId, text: PROMPT_TEXT, blocks: promptBlocks(), ...(promptThreadTs ? { thread_ts: promptThreadTs } : {}) },
    { idempotencyKey: `privacy-prompt:${channelId}:${messageTs}` },
  ).catch((err) => log.warn({ err }, 'privacy prompt failed'));
}

/**
 * For a user who has agreed (call after hasAgreed): if the policy changed since, tell them once, ephemerally, in
 * `threadTs`'s thread or at the channel / DM root. Never blocks the request: a failure is only logged.
 */
export async function noticePolicyUpdate(opts: { userId: string; channelId: string; threadTs?: string; messageTs: string }): Promise<void> {
  const { userId, channelId, threadTs, messageTs } = opts;
  try {
    if (!(await claimNotice(userId))) return;
    log.info({ userId, channelId }, 'privacy policy update notice');
    await slackCall(
      'chat.postEphemeral',
      { channel: channelId, user: userId, text: UPDATED_TEXT, blocks: updatedBlocks(), ...(threadTs ? { thread_ts: threadTs } : {}) },
      { idempotencyKey: `privacy-updated:${channelId}:${messageTs}` },
    );
  } catch (err) {
    log.warn({ err, userId }, 'privacy update notice failed');
  }
}

/** A held message was deleted, or edited to `##`, in Slack: never replay it. */
export async function dropHeldMessage(channelId: string, ts: string): Promise<void> {
  await sql`delete from privacy_held
            where (item->>'kind' = 'redirect' and item->'event'->>'channel' = ${channelId} and item->'event'->>'ts' = ${ts})
               or (item->>'kind' = 'batch' and item->>'ts' = ${ts} and split_part(item->>'threadId', ':', 1) = ${channelId})`;
}

/** A held group ping was edited in Slack: replay the edited text. */
export async function updateHeldMessage(channelId: string, msg: SlackMessage): Promise<void> {
  await sql`update privacy_held set item = jsonb_set(item, '{event}', (item->'event') || ${sql.json(msg as any)}::jsonb)
            where item->>'kind' = 'redirect' and item->'event'->>'channel' = ${channelId} and item->'event'->>'ts' = ${msg.ts}`;
}

/** "I agree": record it (only for the version the prompt showed), replace the prompt, replay the held messages. */
export async function handlePrivacyAgree(ctx: ActionContext): Promise<void> {
  const { version } = privacyPolicy();
  if (ctx.value && ctx.value !== version) {
    // The policy changed since this prompt was posted: show the new one instead of recording consent to it unseen.
    // In a thread, response_url posts land at the channel root, so the new prompt goes in with chat.postEphemeral.
    await ephemeral(ctx, 'The privacy policy changed since that message. Here is the current one.', { replace: true });
    const threadTs = ctx.threadTs && ctx.threadTs !== ctx.messageTs ? ctx.threadTs : undefined;
    if (ctx.channelId && threadTs) {
      await slackCall('chat.postEphemeral', { channel: ctx.channelId, user: ctx.userId, thread_ts: threadTs, text: PROMPT_TEXT, blocks: promptBlocks() }).catch((err) =>
        log.warn({ err }, 'privacy re-prompt failed'),
      );
    } else {
      await respond(ctx.responseUrl, { response_type: 'ephemeral', replace_original: false, text: PROMPT_TEXT, blocks: promptBlocks() });
    }
    return;
  }
  await recordAgreement(ctx.userId);
  const n = await sql<{ n: number }[]>`select count(*)::int as n from privacy_held
                                       where user_id = ${ctx.userId} and created_at > now() - ${HOLD_REPLAY_MS / 1000} * interval '1 second'`;
  await ephemeral(ctx, n[0]!.n ? 'Thanks! Getting to your message now.' : 'Thanks! You can ask me anything now.', { replace: true });
  await replayHeld(ctx.userId);
}

/**
 * Replay a user's held messages, oldest first. Each row is claimed (claimed_at, so a concurrent replay skips it), then
 * replayed, then deleted: a crash or error leaves it claimed, and the `pipeline:privacy-replay` maintenance task
 * (retryStaleReplays) picks it up once the claim is CLAIM_STALE_S old. Replaying one twice is harmless: the batch is
 * keyed by ts and the redirect post is idempotent. Rows over HOLD_REPLAY_MS old are deleted without replay.
 */
async function replayHeld(userId: string): Promise<void> {
  const rows = await sql<{ id: string; item: HeldItem; createdAt: Date }[]>`
    update privacy_held set claimed_at = now()
    where user_id = ${userId} and (claimed_at is null or claimed_at < now() - ${CLAIM_STALE_S} * interval '1 second')
    returning id, item, created_at`;
  rows.sort((a, b) => Number(a.id) - Number(b.id));
  let replayed = 0;
  for (const row of rows) {
    if (Date.now() - new Date(row.createdAt).getTime() < HOLD_REPLAY_MS) {
      try {
        await replayItem(userId, row.item);
        replayed++;
      } catch (err) {
        log.warn({ err, userId }, 'replaying a held message failed');
        continue;
      }
    }
    await sql`delete from privacy_held where id = ${row.id}`;
  }
  log.info({ userId, replayed, claimed: rows.length }, 'privacy: held messages replayed');
}

async function replayItem(userId: string, item: HeldItem): Promise<void> {
  if (item.kind === 'redirect') {
    await redirectGroupPing(item.event, await getBotIdentity(), { replay: true });
    return;
  }
  // Private or not is decided by the message as it is now (it may have been edited to add / drop `!p` while held),
  // and a message deleted meanwhile is never answered.
  const { channelId } = parseThreadId(item.threadId);
  const [msg] = await sql<{ text: string; deleted: boolean }[]>`select text, deleted from messages where channel_id = ${channelId} and ts = ${item.ts}`;
  if (msg?.deleted) return;
  // Never in a code channel (intake: its Status tab lists every run there).
  const canBePrivate = (item.kind === 'private' || item.reason === 'mention') && !(await isCodeChannel(channelId).catch(() => false));
  const isPrivate = msg && canBePrivate ? isEphemeralRequest(msg.text, (await getBotIdentity()).userId) : item.kind === 'private';
  if (isPrivate) {
    await startPrivateTurn({ threadId: item.threadId, authorId: userId, ts: item.ts });
    return;
  }
  // A held `!p` request edited into an ordinary mention.
  const reason: BatchReason = item.kind === 'private' ? 'mention' : item.reason;
  if (reason === 'dm' || reason === 'mention') showIntakeStatus(item.threadId, userId, item.ts);
  await addToBatch(item.threadId, userId, item.ts, reason);
}

/** Maintenance: retry replays left claimed by an error or a crash (still young enough to answer). */
export async function retryStaleReplays(): Promise<void> {
  const users = await sql<{ userId: string }[]>`
    select distinct user_id from privacy_held
    where claimed_at < now() - ${CLAIM_STALE_S} * interval '1 second' and created_at > now() - ${HOLD_REPLAY_MS / 1000} * interval '1 second'`;
  for (const { userId } of users) await replayHeld(userId).catch((err) => log.warn({ err, userId }, 'retrying a held replay failed'));
}

/**
 * App Home "Withdraw consent & delete my data" (or "Delete my data" before agreeing): forget their consent, held
 * messages, memory, pending reminders and active watches; delete each message of theirs we've stored, and everything
 * in their DMs with the bot, the way a Slack deletion does (applyDelete: text and files gone, traces in that channel
 * since then dropped), plus the summaries of threads they wrote in. Their queued batches and the turns answering
 * them are dropped / stopped (without treating a thread root as gone: it is still in Slack). Messages they write
 * afterwards are stored as context again, as for anyone who hasn't agreed. Ends with a DM saying what was deleted.
 */
/** Cancel the user's active subagents. Returns how many. */
async function cancelOwnSubagents(userId: string): Promise<number> {
  const rows = await sql<{ id: string; threadId: string }[]>`
    select id, thread_id from subagents where owner_id = ${userId} and status in ('running', 'idle')`;
  let n = 0;
  for (const r of rows) {
    try {
      await cancelSubagent({ threadId: r.threadId, subagentId: r.id, actor: userId });
      n++;
    } catch (err) {
      log.warn({ err, userId, subagentId: r.id }, 'privacy withdraw: cancelling a subagent failed');
    }
  }
  return n;
}

export async function handlePrivacyWithdraw(ctx: ActionContext): Promise<void> {
  const userId = ctx.userId;
  const wasAgreed = await hasAgreed(userId);
  await forgetConsent(userId);
  await sql`delete from privacy_held where user_id = ${userId}`;
  // Their private (`!p`) answers, kept for the "Send to thread" button.
  await sql`delete from ephemeral_replies where user_id = ${userId}`;
  const facts = await deleteAllFacts(userId);
  await sql`update reminders set status = 'cancelled', text = '' where owner_id = ${userId} and status = 'pending'`;
  await sql`update watches set status = 'cancelled', criteria = '', state = '{}'::jsonb where owner_id = ${userId} and status = 'active'`;
  // Failure reports about their requests or quoting them (the rest of their DMs' go with the messages below).
  await sql`delete from failure_reports where speaker_id = ${userId} or evidence @> ${sql.json([{ userId }] as any)}`;
  await sql`delete from thread_summaries where thread_id in (select distinct thread_id from messages where user_id = ${userId} and thread_id is not null)`;
  // Code-channel seed summaries and briefs they asked for or that cover threads they wrote in (before their messages go).
  const codeChannelSeeds = await forgetUserCodeChannelData(userId);
  // Their vault: credentials, connector connections, saved browser sessions, approvals and the audit log.
  const credentials = await deleteAllVaultData(userId).catch((err) => {
    log.warn({ err, userId }, 'privacy withdraw: deleting their vault failed');
    return 0;
  });
  // Their connector permission settings and cached tool lists; aborts their in-flight connector calls.
  await deleteConnectorData(userId).catch((err) => log.warn({ err, userId }, 'privacy withdraw: deleting their connector settings failed'));
  // Their subagents: cancelled, so the sandbox sweep (docs/sandbox.md, every 30 s) destroys their sandboxes and paused
  // snapshots, with any credential files or loaded browser sessions in them. A running one stops at its next step.
  const subagents = await cancelOwnSubagents(userId).catch((err) => (log.warn({ err, userId }, 'privacy withdraw: cancelling their subagents failed'), 0));
  // Theirs anywhere, and everything (the bot's replies too) in their DMs with the bot.
  const msgs = await sql<{ channelId: string; ts: string; threadId: string | null; userId: string | null }[]>`
    select channel_id, ts, thread_id, user_id from messages
    where not deleted and (user_id = ${userId}
      or channel_id in (select t.channel_id from threads t where t.is_dm and exists (select 1 from messages m where m.thread_id = t.id and m.user_id = ${userId})))
    order by ts::numeric`;
  let deleted = 0;
  for (const m of msgs) {
    try {
      await applyDelete(m.channelId, m.ts);
      if (m.userId === userId) deleted++;
      if (m.threadId && m.userId === userId) {
        const threadId = m.threadId;
        await removeFromBatch(threadId, userId, m.ts);
        await removeMessageFromTurns(threadId, m.ts, () => requestThreadStop(threadId));
      }
    } catch (err) {
      log.warn({ err, userId }, 'privacy withdraw: deleting a message failed');
    }
  }
  // Files made for them or their uploads' stored copies, and the Slack copies of their large files, right away.
  const files = await deleteFilesOwnedBy(userId).catch((err) => {
    log.warn({ err, userId }, 'privacy withdraw: deleting their files failed');
    return 0;
  });
  // Again, for a failure review that loaded their messages before they were deleted and filed after the first pass.
  await sql`delete from failure_reports where speaker_id = ${userId} or evidence @> ${sql.json([{ userId }] as any)}`;
  // The stored tool calls of their turns (get_tool_result, src/agent/tool-calls.ts), after their turns were stopped.
  await sql`delete from tool_calls where author_id = ${userId}`;
  log.info({ userId, wasAgreed, facts, messages: deleted, of: msgs.length, files, codeChannelSeeds, credentials, subagents }, 'privacy: consent withdrawn, data deleted');
  await publishHome(userId);
  const text =
    (wasAgreed ? "Done: you've withdrawn your consent to my privacy policy. I won't answer you until you agree again. " : 'Done. ') +
    `I deleted ${facts} remembered fact${facts === 1 ? '' : 's'}, ${deleted} stored message${deleted === 1 ? '' : 's'} of yours (with their files), ${files} file${files === 1 ? '' : 's'} I made for you or stored from your uploads, our DMs, ` +
    `your reminders and watches, ${credentials} stored credential${credentials === 1 ? '' : 's'} and connection${credentials === 1 ? '' : 's'} with their usage log, and the records of my answers in those conversations.` +
    (subagents ? ` I stopped ${subagents} background task${subagents === 1 ? '' : 's'} of yours; their code sandboxes (with any credentials or logins loaded into them) are deleted within a few minutes.` : '') +
    ' Other copies go within 30 days. Messages in Slack itself are untouched.';
  await slackCall('chat.postMessage', { channel: userId, text }, { idempotencyKey: `privacy-withdraw:${userId}:${ctx.triggerId ?? ctx.messageTs ?? Date.now()}` }).catch((err) =>
    log.warn({ err }, 'privacy withdraw DM failed'),
  );
}
