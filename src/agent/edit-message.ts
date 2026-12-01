/**
 * edit_message / delete_message (front agent): correct or remove one of the bot's own earlier messages in the current
 * thread (chat.update / chat.delete) instead of posting a correction below it.
 *
 * Only the bot's ordinary messages in this thread qualify. Left alone: other people's and bots' messages, this turn's
 * own reply (still being finished: final layout, files, plan card), standalone plan cards, approval cards, live
 * preview messages, shared private answers, send_message posts (attributed to the person who asked), a code channel's
 * parent posts (the parent thread's words) and the moderators' channel. The thread's root can be edited, not deleted
 * (that ends the thread). Hidden in private (`!p`) turns: the change would be public.
 *
 * A deletion drops the records that may hold the message (traces, failure reports) like any deleted message
 * (PRIVACY.md): it isn't marked as the bot tidying up (noteSelfDeleted).
 *
 * An edit keeps the message's extras (charts, tables, images…), quick-reply buttons and plan card, and puts `Edited · `
 * in front of its response-time footer (no footer: Slack's own "(edited)" mark is the only one). A message whose
 * layout is rebuilt from the DB (cards.reply_text, reply_buttons.reply_text) gets the new text there too, so a later
 * re-render (a button press, a card update) shows it rather than the old text.
 */
import { tool } from 'ai';
import { z } from 'zod';
import { env } from '../config.js';
import { sql } from '../db/index.js';
import { appendEvent } from '../core/events.js';
import { getBotIdentity, slackErrorCode } from '../core/slack.js';
import { registerTool, type ToolContext } from '../core/tools.js';
import { log } from '../log.js';
import { normalizeTs } from '../tools/util.js';
import { neutralizeBroadcasts } from '../pipeline/guidelines.js';
import { isParentPostUsername } from '../features/code-channels/parent-message.js';
import { continueTurnSchema } from './turn-end.js';
import { privateViewer, type FrontTurnState } from './turn-state.js';
import { editMessage } from './reply.js';
import { renderCardWithReplyText, rerenderButtonsMessage, scheduleCardRender } from './cards.js';
import { loadReplyButtons, messageHasLiveCard, setReplyText } from './reply-buttons-store.js';
import { extrasForMessage, saveReplyExtras } from './charts-store.js';
import { extrasFallback, footerBlock, replyBody, type ReplyExtras } from './rich-blocks.js';
import { MAX_MESSAGE_BLOCKS } from './slack-markdown.js';

/** Result prefixes (turn-end.ts responseSucceeded matches them). */
export const EDITED = 'Edited';
export const DELETED = 'Deleted';

type Verb = 'edit' | 'delete';
const notDone = (verb: Verb) => (verb === 'edit' ? 'Not edited' : 'Not deleted');

/** Slack errors worth telling the model in words; anything else is reported by its code. */
const SLACK_REASONS: Record<string, string> = {
  message_not_found: 'the message no longer exists',
  cant_update_message: "Slack doesn't let you edit that message",
  cant_delete_message: "Slack doesn't let you delete that message",
  edit_window_closed: 'it is too old to edit',
  msg_too_long: 'the new text is too long',
  invalid_blocks: 'Slack refused the layout',
};

/**
 * Can this turn edit / delete the message `rawTs`? Returns its normalised ts, or the reason it can't (shown to the
 * model as the tool result).
 */
export async function checkOwnMessage(ctx: ToolContext, rawTs: string | undefined, verb: Verb): Promise<{ ts: string } | { reason: string }> {
  const no = (why: string) => ({ reason: `${notDone(verb)}: ${why}` });
  if (privateViewer(ctx)) return no('this is a private answer; changes to thread messages would be public.');
  const ts = normalizeTs(rawTs);
  if (!ts) return no('give message_ts, the bracketed ts of your message in the thread context (e.g. 1790000000.000100).');
  if (env.MOD_CHANNEL_ID && ctx.channelId === env.MOD_CHANNEL_ID) return no("messages in the moderators' channel are moderation records.");
  const turn = ctx.extras.agentTurn as FrontTurnState | undefined;
  if (turn?.replies.isTurnMessage(ts)) return no("that is this turn's own reply, still being finished; send a short follow-up reply instead.");
  const [m] = await sql<{ threadId: string | null; userId: string | null; botId: string | null; username: string | null; deleted: boolean }[]>`
    select thread_id, user_id, bot_id, username, deleted from messages where channel_id = ${ctx.channelId} and ts = ${ts}`;
  if (!m || m.deleted || m.threadId !== ctx.threadId) return no(`there is no message ${ts} in this thread.`);
  const bot = await getBotIdentity();
  const own = Boolean((m.botId && m.botId === bot.botId) || (m.userId && m.userId === bot.userId));
  if (!own) return no(`${ts} isn't your message; you can only ${verb} your own.`);
  if (isParentPostUsername(m.username, env.BOT_DISPLAY_NAME)) return no("that message passes on the parent thread's words; it isn't yours to change.");
  // Deleting the root ends the thread for everyone (intake handleRootDeleted): an edit is enough.
  if (verb === 'delete' && ts === ctx.threadTs) return no('that message starts this thread; deleting it would end the conversation. Edit it instead.');
  const [p] = await sql<{ sent: boolean; card: boolean; approval: boolean; preview: boolean; shared: boolean }[]>`
    select
      exists (select 1 from sent_messages where channel_id = ${ctx.channelId} and ts = ${ts}) as sent,
      exists (select 1 from ephemeral_replies where channel_id = ${ctx.channelId} and shared_ts = ${ts}) as shared,
      exists (select 1 from cards where channel_id = ${ctx.channelId} and message_ts = ${ts} and reply_text is null) as card,
      exists (select 1 from vault_approvals where card_channel = ${ctx.channelId} and card_ts = ${ts}) as approval,
      exists (select 1 from previews where thread_id = ${ctx.threadId} and message_ts = ${ts}) as preview`;
  if (p?.sent) return no('that message was sent on someone\'s behalf (send_message); it is theirs, not yours to change.');
  if (p?.card) return no('that is a plan card; it updates itself.');
  if (p?.approval) return no('that is an approval card; it updates itself.');
  if (p?.preview) return no('that is a live preview message; it updates itself.');
  if (p?.shared) return no('that is a private answer its asker shared to the thread; it is theirs now.');
  // A plan card in that message still tracks running subagents: deleting it would lose their progress.
  if (verb === 'delete' && (await messageHasLiveCard(ctx.channelId, ts, -1))) return no('that message carries a plan card with subagents still running.');
  return { ts };
}

/**
 * Rewrite a reply message with new markdown text, keeping its extras, buttons and plan card. Throws Slack's error, and
 * stores the new text only once Slack took it.
 */
export async function rewriteReply(channelId: string, ts: string, text: string): Promise<{ fallback: string }> {
  const [card] = await sql<{ id: number }[]>`
    select id from cards where channel_id = ${channelId} and message_ts = ${ts} and reply_text is not null order by id desc limit 1`;
  const [buttons] = await sql<{ id: number }[]>`
    select id from reply_buttons where channel_id = ${channelId} and message_ts = ${ts} order by id desc limit 1`;
  const stored = await extrasForMessage(channelId, ts);
  // A response-time footer gets `Edited · ` in front. Stored first (card and button renders read it from the DB), put
  // back if Slack refuses the edit.
  const markEdited = Boolean(stored?.footer && !stored.edited);
  const extras = markEdited ? { ...stored!, edited: true } : stored;
  if (markEdited) await saveReplyExtras(channelId, ts, extras);
  const cardId = card ? Number(card.id) : null;
  const buttonsId = buttons ? Number(buttons.id) : null;
  const progress = { sent: false };
  try {
    return await renderRewrite(channelId, ts, text, extras, cardId, buttonsId, progress);
  } catch (err) {
    if (markEdited && !progress.sent) await restoreFooter(channelId, ts, stored, cardId, buttonsId);
    throw err;
  }
}

/**
 * Slack refused the edit: put the footer back. A card or buttons render in between may have shown `Edited · ` over the
 * old text, so render the message again from the restored state (best effort).
 */
async function restoreFooter(channelId: string, ts: string, stored: ReplyExtras | null, cardId: number | null, buttonsId: number | null): Promise<void> {
  try {
    await saveReplyExtras(channelId, ts, stored);
    if (cardId != null) await scheduleCardRender(cardId);
    else if (buttonsId != null) {
      const row = await loadReplyButtons(buttonsId);
      if (row) await rerenderButtonsMessage(row);
    }
  } catch (err) {
    log.warn({ err, ts }, 'edit_message: restoring the footer failed');
  }
}

async function renderRewrite(
  channelId: string,
  ts: string,
  text: string,
  extras: ReplyExtras | null,
  cardId: number | null,
  buttonsId: number | null,
  progress: { sent: boolean },
): Promise<{ fallback: string }> {
  const fallback = extrasFallback(text, extras);
  if (cardId != null) {
    // The message is rendered from its plan card (reply text, buttons, extras): render it with the new text, then store
    // the text so later renders keep it (a render that raced this one is settled by the scheduled one).
    await renderCardWithReplyText(cardId, text);
    progress.sent = true;
    await sql`update cards set reply_text = ${text} where channel_id = ${channelId} and message_ts = ${ts} and reply_text is not null`;
    if (buttonsId != null) await setReplyText(buttonsId, text);
    await scheduleCardRender(cardId);
    return { fallback };
  }
  if (buttonsId != null) {
    const row = await loadReplyButtons(buttonsId);
    if (row) {
      // Slack first: a refused edit leaves the stored text as it was.
      await rerenderButtonsMessage({ ...row, replyText: text });
      progress.sent = true;
      await setReplyText(row.id, text);
      return { fallback };
    }
  }
  const footer = footerBlock(extras);
  const body = replyBody(text, extras, { maxBlocks: MAX_MESSAGE_BLOCKS - footer.length, idPrefix: '', buttons: null });
  await editMessage('chat.update', { channel: channelId, ts, text: fallback, blocks: [...body, ...footer] });
  return { fallback };
}

export async function editOwnMessage(ctx: ToolContext, rawTs: string | undefined, rawText: string): Promise<string> {
  const text = neutralizeBroadcasts((rawText ?? '').trim());
  if (!text) return `${notDone('edit')}: the new text is empty (use delete_message to remove a message).`;
  const target = await checkOwnMessage(ctx, rawTs, 'edit');
  if ('reason' in target) return target.reason;
  const { ts } = target;
  let fallback: string;
  try {
    ({ fallback } = await rewriteReply(ctx.channelId, ts, text));
  } catch (err) {
    const code = slackErrorCode(err);
    log.info({ err, code, ts, turnId: ctx.turnId }, 'edit_message failed');
    return `${notDone('edit')}: ${(code && SLACK_REASONS[code]) ?? `Slack said ${code ?? 'an error happened'}`}.`;
  }
  // The stored copy follows now (Slack's message_changed echo does the same), so the rest of this turn sees it.
  await sql`update messages set text = ${fallback}, edited_at = now() where channel_id = ${ctx.channelId} and ts = ${ts} and not deleted`;
  await appendEvent(ctx.threadId, 'bot_edit', 'bot', { ts, turnId: ctx.turnId ?? null });
  (ctx.extras.agentTurn as FrontTurnState | undefined)?.visible.add('edit');
  return `${EDITED} your message ${ts}.`;
}

export async function deleteOwnMessage(ctx: ToolContext, rawTs: string | undefined): Promise<string> {
  const target = await checkOwnMessage(ctx, rawTs, 'delete');
  if ('reason' in target) return target.reason;
  const { ts } = target;
  try {
    // Not marked as the bot tidying up: the echo drops what may hold the message, like any deleted message.
    await editMessage('chat.delete', { channel: ctx.channelId, ts }, { selfDeleted: false });
  } catch (err) {
    const code = slackErrorCode(err);
    log.info({ err, code, ts, turnId: ctx.turnId }, 'delete_message failed');
    return `${notDone('delete')}: ${(code && SLACK_REASONS[code]) ?? `Slack said ${code ?? 'an error happened'}`}.`;
  }
  // Whatever rendered into that message stops: plan cards lose it, its quick-reply buttons are retired.
  await sql`update cards set message_ts = null where channel_id = ${ctx.channelId} and message_ts = ${ts}`;
  await sql`update reply_buttons set expired_at = coalesce(expired_at, now()) where channel_id = ${ctx.channelId} and message_ts = ${ts}`;
  // Hidden from the rest of this turn now; Slack's message_deleted echo clears the stored copy and its files.
  await sql`update messages set text = '', deleted = true where channel_id = ${ctx.channelId} and ts = ${ts}`;
  await appendEvent(ctx.threadId, 'bot_delete', 'bot', { ts, turnId: ctx.turnId ?? null });
  (ctx.extras.agentTurn as FrontTurnState | undefined)?.visible.add('edit');
  return `${DELETED} your message ${ts}.`;
}

const messageTsSchema = z.string().describe('ts of your earlier message in this thread (the bracketed number on its line in the context)');

registerTool({
  name: 'edit_message',
  roles: ['front'],
  build: (ctx) =>
    tool({
      description:
        "Rewrite one of YOUR OWN earlier messages in this thread (shown as edited), instead of posting a correction below it: fix a mistake, a typo or a broken link, or update a status you posted (e.g. 'working on it' → the result). Its charts, tables, images, buttons and plan card stay. Not for this turn's reply, other people's messages or messages you sent for someone (send_message). Ends your turn unless continue_turn is true; when something new happened that people should notice, reply instead (nobody gets notified of an edit).",
      inputSchema: z.object({
        message_ts: messageTsSchema,
        text: z.string().describe("The message's complete new text (Slack-flavoured markdown, like reply's text). It replaces the old text entirely: repeat whatever should stay."),
        continue_turn: continueTurnSchema,
      }),
      execute: async ({ message_ts, text }) => editOwnMessage(ctx, message_ts, text),
    }),
});

registerTool({
  name: 'delete_message',
  roles: ['front'],
  build: (ctx) =>
    tool({
      description:
        "Delete one of YOUR OWN earlier messages in this thread, e.g. when someone asks you to remove it, or it was posted by mistake or duplicated. Can't be undone. Not for this turn's reply, other people's messages or messages you sent for someone (send_message). Ends your turn unless continue_turn is true.",
      inputSchema: z.object({
        message_ts: messageTsSchema,
        continue_turn: continueTurnSchema,
      }),
      execute: async ({ message_ts }) => deleteOwnMessage(ctx, message_ts),
    }),
});
