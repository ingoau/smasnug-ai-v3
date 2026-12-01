/**
 * Tool-call reference: every reported tool call of a front turn (the ones listed in the next turn's
 * <previous_turn_tools>) is stored with its full input and output, clipped, under a stable id (`tc_…`). The
 * `get_tool_result` tool (src/agent/tools.ts) looks one up again in a later turn.
 *
 * Scope: a call only resolves in the same thread for the same speaker (never across users, admins included); a
 * private (`!p`) turn's calls only in that author's private turns. Not redacted (the admin's call), except vault
 * secrets (docs/vault.md): secret tool inputs (save_credential's value / password / totp) are redacted and scrubbed
 * from the call's output, and a failed secret-taking call keeps no output (an error can echo its input). Vault and
 * connector tools scrub secrets from their own output before the model sees it, so what's stored is already clean.
 * The result goes back to the model wrapped as untrusted data. Retention follows traces (features/retention.ts, pipeline/store.ts
 * applyDelete, the privacy withdrawal).
 *
 * Late results: a call that waits on the owner's approval card (outcome mode) or starts a background connector call
 * returns a placeholder in its turn; the real result arrives in a later outcome turn. recordLateResult writes it into
 * the call's row (ids are derived from turn + SDK tool call id, so both sides find the same row whichever comes first).
 */
import { createHash, randomBytes } from 'node:crypto';
import type { TransactionSql } from 'postgres';
import { sql } from '../db/index.js';
import { log } from '../log.js';
import { untrusted } from '../tools/util.js';
import { scrubText } from '../features/vault/scrub.js';
import { asText, TRACE_CLIP } from './trace.js';
import { hasSecretInputs, REDACTED, redactToolInput, secretInputValues } from './tool-redact.js';

/** Max chars kept of a call's input (as JSON) and of its output. */
export const TOOL_CALL_CLIP = TRACE_CLIP.output;

const ID_RE = /^tc_[a-z0-9]{6,20}$/;

export function newToolCallId(): string {
  return `tc_${randomBytes(8).readBigUInt64BE().toString(36).padStart(10, '0').slice(-10)}`;
}

/** The stored id of a turn's tool call (the model's tool call id): a late result finds the same row. */
export function toolCallRef(turnId: number, callId: string): string {
  return `tc_${createHash('sha256').update(`${turnId}:${callId}`).digest().readBigUInt64BE().toString(36).padStart(10, '0').slice(-10)}`;
}

export type ToolCallRecord = {
  id: string;
  tool: string;
  input: unknown;
  /** The result, or the error when `isError`; undefined when the call never finished (stopped). */
  output?: unknown;
  isError?: boolean;
};

/** A call's input and output as stored: everything kept (clipped) except vault secrets. */
export function storedForm(c: Pick<ToolCallRecord, 'tool' | 'input' | 'output' | 'isError'>): { input: string; output: string | null } {
  const input = asText(redactToolInput(c.tool, c.input ?? {}) ?? {}, TOOL_CALL_CLIP);
  if (c.output === undefined) return { input, output: null };
  if (!hasSecretInputs(c.tool)) return { input, output: asText(c.output, TOOL_CALL_CLIP) };
  if (c.isError) return { input, output: REDACTED };
  const secrets = secretInputValues(c.tool, c.input);
  return { input, output: asText(scrubText(asText(c.output, Number.MAX_SAFE_INTEGER), secrets), TOOL_CALL_CLIP) };
}

/**
 * Store a turn's calls. A message deleted in this channel since the turn started may be copied in them (thread
 * context, reads), so they're dropped then, as saveTrace does. Returns the ids actually stored.
 */
export async function saveToolCalls(a: {
  threadId: string;
  turnId: number;
  authorId: string;
  ephemeral: boolean;
  startedAt: Date;
  calls: ToolCallRecord[];
}): Promise<Set<string>> {
  if (!a.calls.length) return new Set();
  const channelId = a.threadId.split(':')[0]!;
  // One row per id (an upsert can't touch a row twice).
  const seen = new Set<string>();
  const calls = a.calls.filter((c) => !seen.has(c.id) && Boolean(seen.add(c.id)));
  const rows = calls.map((c) => ({
    id: c.id,
    threadId: a.threadId,
    channelId,
    turnId: a.turnId,
    authorId: a.authorId,
    ephemeral: a.ephemeral,
    tool: c.tool,
    ...storedForm(c),
    isError: Boolean(c.isError),
    startedAt: a.startedAt,
  }));
  try {
    // A late result recorded first (recordLateResult) is kept: what the turn saw was only its placeholder.
    await sql`
      insert into tool_calls ${sql(rows)} on conflict (id) do update set
        tool = excluded.tool, input = excluded.input, started_at = excluded.started_at,
        output = case when tool_calls.late_result then tool_calls.output else excluded.output end,
        is_error = case when tool_calls.late_result then tool_calls.is_error else excluded.is_error end
      where tool_calls.turn_id = excluded.turn_id`;
    const dropped = await sql<{ id: string }[]>`
      delete from tool_calls t where t.turn_id = ${a.turnId} and exists (
        select 1 from messages m where m.channel_id = ${channelId} and m.deleted and m.deleted_at >= ${a.startedAt})
      returning t.id`;
    const gone = new Set(dropped.map((r) => r.id));
    return new Set(rows.map((r) => r.id).filter((id) => !gone.has(id)));
  } catch (err) {
    log.warn({ err, threadId: a.threadId, turnId: a.turnId }, 'saving tool calls failed');
    return new Set();
  }
}

/**
 * The real result of a turn's tool call that returned a placeholder (awaiting approval, started in the background),
 * written into the call's row, in the transaction that settles it. If the turn is still running (it saves its calls at
 * its end), an invisible row (tool '') holds it until it does; a finished turn that didn't store the call (past the
 * reported cap, dropped after a deletion) gets none. `created_at` moves to now: the output is a copy made now (deletion
 * and retention rules go by it). A failure is logged, never thrown: it must not undo the settling.
 */
export async function recordLateResult(
  tx: TransactionSql<{}>,
  o: { turnId: number | string | null | undefined; callId: string | null | undefined; output: string; isError?: boolean },
): Promise<void> {
  if (o.turnId == null || !o.callId) return;
  const turnId = Number(o.turnId);
  const id = toolCallRef(turnId, o.callId);
  const output = asText(o.output, TOOL_CALL_CLIP);
  try {
    await tx.savepoint(
      (sp) => sp`
        insert into tool_calls (id, thread_id, channel_id, turn_id, author_id, ephemeral, tool, input, output, is_error, started_at, late_result)
        select ${id}, t.thread_id, split_part(t.thread_id, ':', 1), t.id, t.author_id, t.ephemeral, '', '', ${output}, ${Boolean(o.isError)},
               coalesce(t.started_at, now()), true
        from turns t where t.id = ${turnId} and t.finished_at is null
        on conflict (id) do update set output = excluded.output, is_error = excluded.is_error, late_result = true, created_at = now()
        where tool_calls.turn_id = excluded.turn_id`,
    );
    // A finished turn: only a row it stored.
    await tx.savepoint(
      (sp) => sp`
        update tool_calls set output = ${output}, is_error = ${Boolean(o.isError)}, late_result = true, created_at = now()
        where id = ${id} and turn_id = ${turnId}`,
    );
  } catch (err) {
    log.warn({ err, turnId, id }, 'recording a late tool result failed');
  }
}

/** The result part of an outcome turn's input: up to the block's closing tag (drops the instructions after it). */
export function lateResultText(input: string, closingTag: string): string {
  const end = input.lastIndexOf(closingTag);
  return end < 0 ? input : input.slice(0, end + closingTag.length);
}

type StoredCall = { id: string; tool: string; input: string; output: string | null; isError: boolean; createdAt: Date; turnId: number };

/**
 * A stored call visible to this speaker in this thread: theirs, and when it was made in a private turn, only from a
 * private turn of theirs (`viewer` = the current turn's private author, else null). Anything else reads as not found.
 */
export async function findToolCall(threadId: string, speakerId: string, viewer: string | null, id: string): Promise<StoredCall | null> {
  // As shown (`[tc_…]`), quoted, or bare.
  const key = id.trim().replace(/^[\["'`\s]+|[\]"'`\s]+$/g, '').toLowerCase();
  if (!ID_RE.test(key)) return null;
  const [row] = await sql<StoredCall[]>`
    select id, tool, input, output, is_error, created_at, turn_id::int as turn_id from tool_calls
    where id = ${key} and thread_id = ${threadId} and author_id = ${speakerId} and tool <> ''
      and (not ephemeral or author_id = ${viewer})`;
  return row ?? null;
}

/** The get_tool_result text: the call's input and output, inside an untrusted-content wrapper. */
export function renderToolCall(c: StoredCall): string {
  const output = c.output == null ? '(no result: the call was stopped before it finished)' : c.output;
  const body = `tool: ${c.tool}\ninput: ${c.input}\n${c.isError ? 'error' : 'output'}: ${output}`;
  return `Tool call ${c.id} (${c.tool}, ${new Date(c.createdAt).toISOString()}):\n${untrusted('earlier tool call', body)}`;
}

export async function getToolResult(threadId: string, speakerId: string, viewer: string | null, id: string): Promise<string> {
  const c = await findToolCall(threadId, speakerId, viewer, id);
  return c ? renderToolCall(c) : `No tool call "${id.trim()}" of yours in this thread (ids are in <previous_turn_tools>; old calls expire).`;
}
