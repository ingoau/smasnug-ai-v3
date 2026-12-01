import '../tools/test-env.js';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from '../db/index.js';
import { redis } from '../core/redis.js';
import { addFakeHandler, fakeSlackError } from '../core/slack-fake.js';
import { threadIdOf } from '../core/events.js';
import { toolsFor, type ToolContext } from '../core/tools.js';
import { upsertThread } from '../pipeline/store.js';
import { editRetry } from './reply.js';
import { deleteOwnMessage, editOwnMessage } from './edit-message.js';
import { extrasFallback, keepVisible } from './rich-blocks.js';
import { extrasForMessage, saveReplyExtras } from './charts-store.js';
import { isHiddenMessage } from '../pipeline/guidelines.js';
import { endsTurnAfterStep, responseSucceeded } from './turn-end.js';
import { PRIVATE_HIDDEN_TOOLS } from './private-reply.js';

editRetry.delaysMs = [];

const channel = `C${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
const rootTs = `${Math.floor(Date.now() / 1000) - 3600}.000100`;
const threadId = threadIdOf(channel, rootTs);
const otherThreadId = threadIdOf(channel, `${Math.floor(Date.now() / 1000) - 7200}.000100`);
let n = 0;
const nextTs = () => `${Math.floor(Date.now() / 1000) - 600}.${String(++n).padStart(6, '0')}`;

const calls: { method: string; args: any }[] = [];
let failWith: string | null = null;
const remove = addFakeHandler((method, args) => {
  if (args.channel !== channel) return undefined;
  calls.push({ method, args });
  if (failWith && (method === 'chat.update' || method === 'chat.delete')) throw fakeSlackError(failWith);
  return undefined;
});

const ctx = (extras: Record<string, unknown> = {}): ToolContext => ({ role: 'front', threadId, channelId: channel, threadTs: rootTs, speakerId: 'U0INGO', turnId: 7, extras });
/** A front turn's state as edit-message.ts reads it. */
const agentTurn = (o: { ephemeral?: boolean; turnTs?: string[] } = {}) => ({
  turn: { ephemeral: Boolean(o.ephemeral), authorId: 'U0INGO' },
  replies: { isTurnMessage: (ts: string) => (o.turnTs ?? []).includes(ts) },
  visible: new Set<string>(),
});

async function message(o: { thread?: string; user?: string | null; bot?: string | null; username?: string | null; text?: string } = {}): Promise<string> {
  const ts = nextTs();
  await sql`insert into messages (channel_id, ts, thread_id, user_id, bot_id, username, text)
    values (${channel}, ${ts}, ${o.thread ?? threadId}, ${o.user === undefined ? 'UBOT' : o.user}, ${o.bot === undefined ? 'BBOT' : o.bot}, ${o.username ?? null}, ${o.text ?? 'old text'})`;
  return ts;
}
const updates = (ts: string) => calls.filter((c) => c.method === 'chat.update' && c.args.ts === ts);
const deletes = (ts: string) => calls.filter((c) => c.method === 'chat.delete' && c.args.ts === ts);
const stored = async (ts: string) => (await sql<{ text: string; deleted: boolean; editedAt: Date | null }[]>`select text, deleted, edited_at from messages where channel_id = ${channel} and ts = ${ts}`)[0];

beforeEach(async () => {
  calls.length = 0;
  failWith = null;
  await upsertThread({ id: threadId, channelId: channel, threadTs: rootTs, isDm: false });
  await upsertThread({ id: otherThreadId, channelId: channel, threadTs: otherThreadId.split(':')[1]!, isDm: false });
});

afterAll(async () => {
  remove();
  await sql`delete from reply_buttons where channel_id = ${channel}`;
  await sql`delete from reply_charts where channel_id = ${channel}`;
  await sql`delete from cards where channel_id = ${channel}`;
  await sql`delete from sent_messages where channel_id = ${channel}`;
  await sql`delete from ephemeral_replies where channel_id = ${channel}`;
  await sql`delete from vault_approvals where card_channel = ${channel}`;
  await sql`delete from previews where thread_id = ${threadId}`;
  await sql`delete from subagents where thread_id = ${threadId}`;
  await sql`delete from messages where channel_id = ${channel}`;
  await sql`delete from threads where id in (${threadId}, ${otherThreadId})`;
  await sql.end();
  redis.disconnect();
});

describe('edit_message', () => {
  it('rewrites its own message with the new markdown and updates the stored copy', async () => {
    const ts = await message();
    const turn = agentTurn();
    const out = await editOwnMessage(ctx({ agentTurn: turn }), `[${ts}]`, '**Fixed** text, cc @channel');
    expect(out).toBe(`Edited your message ${ts}.`);
    const [u] = updates(ts);
    expect(u).toBeDefined();
    expect(u!.args.text).toContain('Fixed');
    expect(u!.args.text).not.toContain('@channel'); // group pings neutralised
    expect(JSON.stringify(u!.args.blocks)).toContain('Fixed');
    const row = await stored(ts);
    expect(row?.text).toContain('Fixed');
    expect(row?.editedAt).not.toBeNull();
    const [ev] = await sql`select payload from thread_events where thread_id = ${threadId} and type = 'bot_edit' and payload->>'ts' = ${ts}`;
    expect(ev?.payload).toMatchObject({ ts, turnId: 7 });
    expect(turn.visible.has('edit')).toBe(true);
    expect(responseSucceeded('edit_message', out)).toBe(true);
  });

  it("refuses other people's messages, other threads, empty text and this turn's own reply", async () => {
    const theirs = await message({ user: 'U0ALICE', bot: null });
    expect(await editOwnMessage(ctx(), theirs, 'x')).toMatch(/^Not edited: .*isn't your message/);
    const elsewhere = await message({ thread: otherThreadId });
    expect(await editOwnMessage(ctx(), elsewhere, 'x')).toMatch(/^Not edited: there is no message/);
    const mine = await message();
    expect(await editOwnMessage(ctx(), mine, '   ')).toMatch(/^Not edited: the new text is empty/);
    expect(await editOwnMessage(ctx({ agentTurn: agentTurn({ turnTs: [mine] }) }), mine, 'x')).toMatch(/this turn's own reply/);
    expect(await editOwnMessage(ctx(), 'not a ts', 'x')).toMatch(/give message_ts/);
    expect(updates(theirs).length + updates(elsewhere).length + updates(mine).length).toBe(0);
    expect(responseSucceeded('edit_message', 'Not edited: x')).toBe(false);
  });

  it('refuses in a private turn', async () => {
    const ts = await message();
    expect(await editOwnMessage(ctx({ agentTurn: agentTurn({ ephemeral: true }) }), ts, 'x')).toMatch(/private answer/);
    expect(updates(ts)).toHaveLength(0);
    expect(PRIVATE_HIDDEN_TOOLS.has('edit_message')).toBe(true);
    expect(PRIVATE_HIDDEN_TOOLS.has('delete_message')).toBe(true);
  });

  it("leaves send_message posts, standalone plan cards and code channel parent posts alone", async () => {
    const sent = await message();
    await sql`insert into sent_messages (channel_id, ts, requester_id, text) values (${channel}, ${sent}, 'U0INGO', 'hi')`;
    expect(await editOwnMessage(ctx(), sent, 'x')).toMatch(/on someone's behalf/);
    const card = await message();
    await sql`insert into cards (thread_id, channel_id, message_ts) values (${threadId}, ${channel}, ${card})`;
    expect(await deleteOwnMessage(ctx(), card)).toMatch(/^Not deleted: that is a plan card/);
    const relay = await message({ username: 'smasnug ai · from #general' });
    expect(await editOwnMessage(ctx(), relay, 'x')).toMatch(/parent thread's words/);
    const shared = await message();
    await sql`insert into ephemeral_replies (thread_id, channel_id, user_id, text, shared_ts) values (${threadId}, ${channel}, 'U0INGO', 'hi', ${shared})`;
    expect(await editOwnMessage(ctx(), shared, 'x')).toMatch(/private answer its asker shared/);
    const approval = await message();
    await sql`insert into vault_approvals (owner_id, kind, mode, thread_id, title, card_channel, card_ts, expires_at)
      values ('U0INGO', 'fetch', 'wait', ${threadId}, 'Use a key', ${channel}, ${approval}, now() + interval '1 hour')`;
    expect(await editOwnMessage(ctx(), approval, 'x')).toMatch(/approval card/);
    const preview = await message();
    await sql`insert into previews (id, thread_id, requester_id, title, status, message_ts) values (${`pv_${preview}`}, ${threadId}, 'U0INGO', 'site', 'live', ${preview})`;
    expect(await deleteOwnMessage(ctx(), preview)).toMatch(/live preview message/);
    expect(calls.filter((c) => [sent, card, relay, shared, approval, preview].includes(c.args.ts))).toHaveLength(0);
  });

  it('keeps a message that starts with a ## heading visible', async () => {
    const ts = await message();
    expect(await editOwnMessage(ctx(), ts, '## Results\nall good')).toMatch(/^Edited/);
    const [u] = updates(ts);
    // The echo of a `##` text would read as the invisible prefix (handled as a deletion); the blocks keep the heading.
    expect(isHiddenMessage(u!.args.text)).toBe(false);
    expect(JSON.stringify(u!.args.blocks)).toContain('## Results');
    expect(isHiddenMessage((await stored(ts))?.text)).toBe(false);
    expect(keepVisible('-- note')).not.toBe('-- note');
    expect(keepVisible('plain')).toBe('plain');
    // Every reply fallback goes through it: card and button re-renders too.
    expect(isHiddenMessage(extrasFallback('## Heading', null))).toBe(false);
  });

  it('keeps ## headings visible on buttons and plan card messages', async () => {
    const withButtons = await message();
    await sql`insert into reply_buttons (thread_id, channel_id, turn_id, idempotency_key, labels, message_ts, reply_text)
      values (${threadId}, ${channel}, 7, ${`hidden-test:${withButtons}`}, ${sql.json(['Yes'])}, ${withButtons}, 'old text')`;
    expect(await editOwnMessage(ctx(), withButtons, '## Buttons')).toMatch(/^Edited/);
    expect(updates(withButtons).every((u) => !isHiddenMessage(u.args.text))).toBe(true);
    const withCard = await message();
    await sql`insert into cards (thread_id, channel_id, message_ts, reply_text, frozen) values (${threadId}, ${channel}, ${withCard}, 'old text', true)`;
    expect(await editOwnMessage(ctx(), withCard, '-- Card')).toMatch(/^Edited/);
    expect(updates(withCard).length).toBeGreaterThan(0);
    expect(updates(withCard).every((u) => !isHiddenMessage(u.args.text))).toBe(true);
  });

  it('keeps quick-reply buttons and stores the new text for later re-renders', async () => {
    const ts = await message();
    const [b] = await sql<{ id: number }[]>`
      insert into reply_buttons (thread_id, channel_id, turn_id, idempotency_key, labels, message_ts, reply_text)
      values (${threadId}, ${channel}, 7, ${`edit-test:${ts}`}, ${sql.json(['Yes', 'No'])}, ${ts}, 'old text') returning id`;
    expect(await editOwnMessage(ctx(), ts, 'new text')).toMatch(/^Edited/);
    const [u] = updates(ts);
    const blocks = JSON.stringify(u!.args.blocks);
    expect(blocks).toContain('new text');
    expect(blocks).toContain('"actions"');
    const [row] = await sql<{ replyText: string }[]>`select reply_text from reply_buttons where id = ${b!.id}`;
    expect(row?.replyText).toBe('new text');
  });

  it('writes the new text into a plan card that renders the message', async () => {
    const ts = await message();
    const [c] = await sql<{ id: number }[]>`
      insert into cards (thread_id, channel_id, message_ts, reply_text, frozen) values (${threadId}, ${channel}, ${ts}, 'old text', true) returning id`;
    expect(await editOwnMessage(ctx(), ts, 'card reply, fixed')).toMatch(/^Edited/);
    const [row] = await sql<{ replyText: string }[]>`select reply_text from cards where id = ${c!.id}`;
    expect(row?.replyText).toBe('card reply, fixed');
    expect(JSON.stringify(updates(ts).at(-1)?.args.blocks)).toContain('card reply, fixed');
  });

  it("reports Slack refusing a plan card message's edit and keeps the stored text", async () => {
    const ts = await message();
    const [c] = await sql<{ id: number }[]>`
      insert into cards (thread_id, channel_id, message_ts, reply_text, frozen) values (${threadId}, ${channel}, ${ts}, 'old text', true) returning id`;
    failWith = 'msg_too_long';
    expect(await editOwnMessage(ctx(), ts, 'way too long')).toBe('Not edited: the new text is too long.');
    const [row] = await sql<{ replyText: string }[]>`select reply_text from cards where id = ${c!.id}`;
    expect(row?.replyText).toBe('old text');
    expect((await stored(ts))?.text).toBe('old text');
  });

  it('puts "Edited" in front of the response-time footer, on every render path, once', async () => {
    const plain = await message();
    const withButtons = await message();
    const withCard = await message();
    for (const ts of [plain, withButtons, withCard]) await saveReplyExtras(channel, ts, { items: [], footer: 'Responded in 4.2s' });
    await sql`insert into reply_buttons (thread_id, channel_id, turn_id, idempotency_key, labels, message_ts, reply_text)
      values (${threadId}, ${channel}, 7, ${`edit-test:${withButtons}`}, ${sql.json(['Yes', 'No'])}, ${withButtons}, 'old text')`;
    await sql`insert into cards (thread_id, channel_id, message_ts, reply_text, frozen) values (${threadId}, ${channel}, ${withCard}, 'old text', true)`;
    const footerOf = (ts: string) => updates(ts).at(-1)?.args.blocks.find((b: any) => b.block_id?.endsWith('reply_footer'))?.elements[0].text;
    for (const ts of [plain, withButtons, withCard]) {
      expect(await editOwnMessage(ctx(), ts, 'new text')).toMatch(/^Edited/);
      expect(footerOf(ts)).toBe('Edited · Responded in 4.2s');
      expect(await extrasForMessage(channel, ts)).toMatchObject({ footer: 'Responded in 4.2s', edited: true });
    }
    // A second edit doesn't repeat it.
    expect(await editOwnMessage(ctx(), plain, 'newer text')).toMatch(/^Edited/);
    expect(footerOf(plain)).toBe('Edited · Responded in 4.2s');
  });

  it('adds no footer to a message without one, and leaves the footer alone when Slack refuses', async () => {
    const bare = await message();
    expect(await editOwnMessage(ctx(), bare, 'new text')).toMatch(/^Edited/);
    expect(JSON.stringify(updates(bare)[0]!.args.blocks)).not.toContain('Edited');
    const refused = await message();
    await saveReplyExtras(channel, refused, { items: [], footer: 'Responded in 4.2s' });
    failWith = 'msg_too_long';
    expect(await editOwnMessage(ctx(), refused, 'x')).toMatch(/^Not edited/);
    expect(await extrasForMessage(channel, refused)).toEqual({ items: [], footer: 'Responded in 4.2s' });
    const refusedCard = await message();
    await saveReplyExtras(channel, refusedCard, { items: [], footer: 'Responded in 4.2s' });
    await sql`insert into cards (thread_id, channel_id, message_ts, reply_text, frozen) values (${threadId}, ${channel}, ${refusedCard}, 'old text', true)`;
    expect(await editOwnMessage(ctx(), refusedCard, 'x')).toMatch(/^Not edited/);
    expect(await extrasForMessage(channel, refusedCard)).toEqual({ items: [], footer: 'Responded in 4.2s' });
  });

  it("reports Slack's refusal and leaves the stored copy", async () => {
    const ts = await message();
    failWith = 'message_not_found';
    expect(await editOwnMessage(ctx(), ts, 'x')).toBe('Not edited: the message no longer exists.');
    expect((await stored(ts))?.text).toBe('old text');
  });
});

describe('delete_message', () => {
  it('deletes its own message, retires its buttons and drops the stored copy', async () => {
    const ts = await message();
    const [b] = await sql<{ id: number }[]>`
      insert into reply_buttons (thread_id, channel_id, turn_id, idempotency_key, labels, message_ts, reply_text)
      values (${threadId}, ${channel}, 7, ${`delete-test:${ts}`}, ${sql.json(['Yes'])}, ${ts}, 'old text') returning id`;
    const turn = agentTurn();
    const out = await deleteOwnMessage(ctx({ agentTurn: turn }), ts);
    expect(out).toBe(`Deleted your message ${ts}.`);
    expect(deletes(ts)).toHaveLength(1);
    expect(await stored(ts)).toMatchObject({ deleted: true, text: '' });
    const [row] = await sql<{ expiredAt: Date | null }[]>`select expired_at from reply_buttons where id = ${b!.id}`;
    expect(row?.expiredAt).not.toBeNull();
    // Not marked as tidying up: the echo drops records that may hold it, like any deleted message (applyDelete).
    expect(await redis.get(`self-deleted:${channel}:${ts}`)).toBeNull();
    expect(turn.visible.has('edit')).toBe(true);
    expect(responseSucceeded('delete_message', out)).toBe(true);
  });

  it("refuses the thread's root (deleting it would end the thread) but may edit it", async () => {
    await sql`insert into messages (channel_id, ts, thread_id, user_id, bot_id, text) values (${channel}, ${rootTs}, ${threadId}, 'UBOT', 'BBOT', 'root')
      on conflict do nothing`;
    expect(await deleteOwnMessage(ctx(), rootTs)).toMatch(/^Not deleted: that message starts this thread/);
    expect(deletes(rootTs)).toHaveLength(0);
    expect(await editOwnMessage(ctx(), rootTs, 'root, fixed')).toMatch(/^Edited/);
  });

  it('refuses a message whose plan card still has subagents running', async () => {
    const ts = await message();
    const [c] = await sql<{ id: number }[]>`insert into cards (thread_id, channel_id, message_ts, reply_text) values (${threadId}, ${channel}, ${ts}, 'working') returning id`;
    const sa = `sa_${ts.replace('.', '')}`;
    await sql`insert into subagents (id, thread_id, owner_id, title) values (${sa}, ${threadId}, 'U0INGO', 'task')`;
    await sql`insert into runs (subagent_id, thread_id, instructions, status, card_id) values (${sa}, ${threadId}, 'go', 'running', ${c!.id})`;
    expect(await deleteOwnMessage(ctx(), ts)).toMatch(/subagents still running/);
    expect(deletes(ts)).toHaveLength(0);
  });

  it("refuses other people's messages and already deleted ones", async () => {
    const theirs = await message({ user: 'U0ALICE', bot: null });
    expect(await deleteOwnMessage(ctx(), theirs)).toMatch(/^Not deleted: .*isn't your message/);
    const gone = await message();
    await sql`update messages set deleted = true where channel_id = ${channel} and ts = ${gone}`;
    expect(await deleteOwnMessage(ctx(), gone)).toMatch(/^Not deleted: there is no message/);
    expect(deletes(theirs).length + deletes(gone).length).toBe(0);
  });
});

describe('registration and turn ending', () => {
  it('gives both tools to the front agent only', () => {
    const front = toolsFor('front', ctx());
    expect(front.edit_message).toBeDefined();
    expect(front.delete_message).toBeDefined();
    expect(toolsFor('child', ctx()).edit_message).toBeUndefined();
  });

  it('ends the turn after a successful edit / delete unless continue_turn', () => {
    const call = (toolName: string, input: unknown = {}) => ({ toolCallId: toolName, toolName, input });
    expect(endsTurnAfterStep([call('edit_message')], [{ toolCallId: 'edit_message', toolName: 'edit_message', output: 'Edited your message 1.2.' }])).toBe(true);
    expect(endsTurnAfterStep([call('delete_message')], [{ toolCallId: 'delete_message', toolName: 'delete_message', output: 'Deleted your message 1.2.' }])).toBe(true);
    expect(endsTurnAfterStep([call('edit_message', { continue_turn: true })], [{ toolCallId: 'edit_message', toolName: 'edit_message', output: 'Edited your message 1.2.' }])).toBe(false);
    expect(endsTurnAfterStep([call('edit_message')], [{ toolCallId: 'edit_message', toolName: 'edit_message', output: 'Not edited: no.' }])).toBe(false);
  });
});
