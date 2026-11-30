/**
 * Daily retention. Keep only what's needed: thread data, runs, subagent histories, traces and usage go after ~30 days;
 * short-lived coordination rows after ~2 days. Per-user memory is the exception (expires by last_used).
 * sent_messages / reports are kept so reports keep their original sender. Files the bot made go 30 days after
 * creation, uploads with the messages they came on. Bot reports (report_user) go 30 days
 * after review; pending ones are kept until reviewed.
 */
import { readdir, stat, unlink, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { limits } from '../config.js';
import { sql } from '../db/index.js';
import { log } from '../log.js';
import { retainCodeChannels } from './code-channels/store.js';
import { expireFacts } from './memory/store.js';
import { sweepLargeFiles } from '../files/large.js';

export const SHORT_RETENTION_MS = 2 * 24 * 60 * 60 * 1000;
export const IMAGE_CACHE_DIR = path.resolve(process.cwd(), '.cache/images');

const secs = (ms: number) => Math.floor(ms / 1000);

export async function runRetention(now = Date.now()): Promise<Record<string, number>> {
  const long = secs(limits.retentionMs);
  const short = secs(SHORT_RETENTION_MS);
  const counts: Record<string, number> = {};
  const run = async (name: string, q: PromiseLike<readonly unknown[]>) => {
    try {
      counts[name] = (await q).length;
    } catch (err) {
      log.error({ err, step: name }, 'retention step failed');
    }
  };
  const older = (s: number) => sql`now() - ${s} * interval '1 second'`;

  // Whole threads without recent activity (cascades to messages, events, turns, cards, subagents, runs, images…).
  await run(
    'threads',
    sql`delete from threads t where t.last_activity_at < ${older(long)}
        and not exists (select 1 from runs r where r.thread_id = t.id and r.status in ('queued', 'running'))
        returning t.id`,
  );
  // Old rows inside still-active threads.
  await run('thread_events', sql`delete from thread_events where created_at < ${older(long)} returning id`);
  await run('runs', sql`delete from runs where created_at < ${older(long)} and status not in ('queued', 'running') returning id`);
  await run(
    'subagents',
    sql`delete from subagents s where s.last_active_at < ${older(long)} and s.status <> 'running'
        and not exists (select 1 from runs r where r.subagent_id = s.id and r.status in ('queued', 'running'))
        returning s.id`,
  );
  await run('turns', sql`delete from turns where created_at < ${older(long)} and status not in ('pending', 'running') returning id`);
  await run('cards', sql`delete from cards where created_at < ${older(long)} returning id`);
  await run('reply_buttons', sql`delete from reply_buttons where created_at < ${older(long)} returning id`);
  await run('messages', sql`delete from messages where created_at < ${older(long)} returning ts`);
  // Rolling thread summaries (src/context/summary.ts) are derived from stored messages: they go once the oldest
  // message folded in is past the window (rebuilt from what's left on the next turn), and when a reply they cover was
  // deleted in Slack (checked before that message's content is dropped below).
  await run('thread_summaries', sql`delete from thread_summaries where oldest_message_at < ${older(long)} returning thread_id`);
  await run(
    'thread_summaries_deleted',
    sql`delete from thread_summaries s where exists (
          select 1 from messages m where m.thread_id = s.thread_id and m.deleted and (m.text <> '' or m.files <> '[]')
            and m.ts::numeric <= s.covered_ts::numeric)
        returning s.thread_id`,
  );
  // Model traces (src/agent/trace.ts) hold copies of thread and channel content: same window, and a trace in the
  // channel of a message deleted in Slack goes if it ran after the message was posted and started before the deletion
  // (applyDelete / saveTrace do it at once; this catches stragglers). Copies in tool results from other channels
  // (searches, reads) only go with the window.
  await run('traces', sql`delete from traces where created_at < ${older(long)} returning id`);
  await run(
    'traces_deleted',
    sql`delete from traces t where exists (
          select 1 from messages m where m.channel_id = t.channel_id and m.deleted and m.deleted_at is not null
            and m.deleted_at >= t.created_at and to_timestamp(m.ts::numeric) <= coalesce(t.finished_at, now()))
        returning t.id`,
  );
  // Stored tool calls (get_tool_result, src/agent/tool-calls.ts) hold the same kind of copies: the same rules.
  await run('tool_calls', sql`delete from tool_calls where created_at < ${older(long)} returning id`);
  await run(
    'tool_calls_deleted',
    sql`delete from tool_calls t where exists (
          select 1 from messages m where m.channel_id = t.channel_id and m.deleted and m.deleted_at is not null
            and m.deleted_at >= t.started_at and to_timestamp(m.ts::numeric) <= t.created_at)
        returning t.id`,
  );
  await run(
    'prompt_versions',
    sql`delete from prompt_versions p where p.created_at < ${older(long)} and not exists (select 1 from traces t where t.prompt_hash = p.hash) returning hash`,
  );
  // Copies of messages deleted in Slack: drop the content right away.
  await run('messages_deleted_content', sql`update messages set text = '', files = '[]', attachments = '[]' where deleted and (text <> '' or files <> '[]' or attachments <> '[]') returning ts`);
  // File store (src/files/): files the bot made go 30 days after creation; uploads go with message retention, and
  // right away when their Slack message was deleted (normally done at deletion time; this catches stragglers).
  await run('files_created', sql`delete from files where origin = 'created' and created_at < ${older(secs(limits.createdFileRetentionMs))} returning id`);
  await run('files_uploads', sql`delete from files where origin = 'upload' and created_at < ${older(long)} returning id`);
  await run(
    'files_uploads_deleted',
    sql`delete from files f where f.origin = 'upload' and f.message_ts is not null and exists (
          select 1 from messages m where m.channel_id = coalesce(f.source_channel_id, f.channel_id) and m.ts = f.message_ts and m.deleted)
        returning f.id`,
  );
  // Large files' Slack copies (src/files/large.ts) whose rows just went, and stale staging temp dirs.
  try {
    const lf = await sweepLargeFiles();
    counts.large_file_blobs = lf.blobs;
    counts.large_file_temp_dirs = lf.tempDirs;
  } catch (err) {
    log.error({ err, step: 'large_files' }, 'retention step failed');
  }
  await run('usage', sql`delete from usage where created_at < ${older(long)} returning id`);
  // Failure reports (src/features/failures/) quote conversation content: same window as traces.
  await run('failure_reports', sql`delete from failure_reports where created_at < ${older(long)} returning id`);
  await run(
    'bot_reports',
    sql`delete from bot_reports where status <> 'pending' and coalesce(reviewed_at, created_at) < ${older(long)} returning id`,
  );

  // Private (`!p`) answers: only their "Send to thread" button reads them, and Slack drops the ephemeral long before.
  await run('ephemeral_replies', sql`delete from ephemeral_replies where created_at < now() - interval '7 days' returning id`);
  // Canvases the bot made stay in Slack (user deliverables); the row that makes one editable goes after long disuse.
  await run('bot_canvases', sql`delete from bot_canvases where last_used_at < ${older(secs(limits.canvasRowExpiryMs))} returning canvas_id`);
  // Reminders / watches (src/features/schedule): finished ones go after the retention window. Watch snapshots are
  // already dropped when a watch ends; notifications follow the same window.
  await run(
    'reminders',
    sql`delete from reminders where status not in ('pending', 'firing') and coalesce(fired_at, updated_at) < ${older(long)} returning id`,
  );
  // Code channels (docs/code-channels.md, Retention and withdrawal): rows go with their conversation thread (cascade,
  // above); seed summaries / briefs are blanked after the window and archived channels idle past it are dropped.
  try {
    const cc = await retainCodeChannels(limits.retentionMs);
    counts.code_channel_seeds = cc.blanked;
    counts.code_channels = cc.deleted;
  } catch (err) {
    log.error({ err, step: 'code_channels' }, 'retention step failed');
  }
  await run('watches', sql`delete from watches where status <> 'active' and coalesce(ended_at, created_at) < ${older(long)} returning id`);
  await run('watch_notifications', sql`delete from watch_notifications where created_at < ${older(long)} returning id`);

  await run('memory_pruned', sql`delete from memory_pruned where created_at < ${older(long)} returning id`);

  await run('pending_sends', sql`delete from pending_sends where created_at < ${older(short)} returning id`);
  await run('idempotency_keys', sql`delete from idempotency_keys where created_at < ${older(short)} returning key`);
  await run('privacy_held', sql`delete from privacy_held where created_at < ${older(short)} returning id`);
  await run('slack_events_seen', sql`delete from slack_events_seen where received_at < ${older(short)} returning event_id`);

  try {
    counts.user_memory = await expireFacts(limits.memoryFactExpiryMs);
  } catch (err) {
    log.error({ err }, 'memory expiry failed');
  }
  counts.image_files = await pruneDir(IMAGE_CACHE_DIR, now - limits.retentionMs);
  log.info({ counts }, 'retention done');
  return counts;
}

/** Delete files older than `cutoff` (mtime) under dir, recursively; remove emptied subdirectories. */
export async function pruneDir(dir: string, cutoff: number): Promise<number> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0; // doesn't exist
  }
  let n = 0;
  for (const e of entries) {
    const p = path.join(dir, e.name);
    try {
      if (e.isDirectory()) {
        n += await pruneDir(p, cutoff);
        if ((await readdir(p)).length === 0) await rmdir(p);
      } else if (e.isFile() && (await stat(p)).mtimeMs < cutoff) {
        await unlink(p);
        n++;
      }
    } catch (err) {
      log.warn({ err, path: p }, 'image cache prune failed');
    }
  }
  return n;
}
