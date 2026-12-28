/**
 * Pure formatting of Slack messages for model context. No I/O — callers resolve names / file ids first.
 *
 * Line format (one message; text may span lines):
 *   [1727950000.123456 · 2024-10-03 10:06 UTC] <@U123|Ingo>: hello <@U456|Bob> [file file_k3x9q2mf7a: screenshot.png, image, from <@U123|Ingo> — "Grafana panel"]
 *   [1727950001.000200 · 2024-10-03 10:06 UTC] [bot] Gorkie: …
 *   [1727950002.000300 · 2024-10-03 10:06 UTC] [bot] Smasnug (you): … [reactions: :+1: ×2 (<@U123|Ingo>, <@U456|Sam>), :eyes: (you)]
 *   [1727950003.000400 · 2024-10-03 10:06 UTC] [bot] Smasnug (you): which board? [buttons: ESP32 | Pico; <@U123|Ingo> pressed "Pico"]
 *   [1727950004.000500 · 2024-10-03 10:06 UTC] <@U123|Ingo>: Pico (button)
 * People are always `<@id|Name>` (personRef): a user-chosen name never sits loose next to message text.
 * The bracketed number is the message ts (used by react / read_thread before_ts / read_channel before_ts), followed
 * by its UTC date (tsLabel): models misread raw epoch seconds.
 */
import type { MessageAttachment, MessageReaction, SlackFileRef } from '../core/types.js';
import { contextFileLabel, type ContextFile } from '../files/format.js';
import { parseSlackPermalink } from '../tools/util.js';
import { isParentPostUsername } from '../features/code-channels/parent-message.js';

export interface RenderMsg {
  ts: string;
  userId: string | null;
  botId: string | null;
  username: string | null;
  text: string;
  files: SlackFileRef[];
  edited?: boolean;
  deleted?: boolean;
  /** Channel messages only: number of thread replies. */
  replyCount?: number;
  reactions?: MessageReaction[];
  /** Quick-reply buttons the bot offered under this message (and who pressed which). */
  buttons?: {
    labels: string[];
    pressedBy?: string | null;
    pressedLabel?: string | null;
    /** Per label: the tool an action button runs (null / missing = not an action button). */
    actions?: (string | null)[];
    /** What the pressed action button's call did. */
    outcome?: { ok: boolean; text: string } | null;
    /** Left unpressed and retired (the bot answered a newer message): no longer shown or pressable. */
    retired?: boolean;
  };
  /** This "message" is a quick-reply button press (its text is the label). */
  viaButton?: boolean;
  /** Forwarded messages and link unfurls shown with it (normalize.ts attachmentsFromSlack). */
  attachments?: MessageAttachment[];
}

export interface FormatEnv {
  /** userId → display name (authors, mentions). Missing ids render without a name. */
  names: Map<string, string>;
  /**
   * Slack file id → its file-store entry in this thread (src/files/store.ts registerSlackFiles). Files without one
   * (e.g. other threads' messages) render as a plain `[file: name]`.
   */
  files?: Map<string, ContextFile>;
  /** The bot itself, so its own messages are labelled "(you)". */
  self?: { userId?: string; botId?: string; name: string };
  /** Message text longer than this is cut with " [truncated]". */
  maxChars: number;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|heic|heif|bmp|tiff?|avif)$/i;

/** Raster images we can read (SVG deliberately excluded — treated as a plain file). */
export function isImageFile(f: SlackFileRef): boolean {
  const mt = (f.mimetype ?? '').toLowerCase();
  if (mt === 'image/svg+xml') return false;
  if (mt.startsWith('image/')) return true;
  return !mt && IMAGE_EXT.test(f.name ?? '');
}

export function compareTs(a: string, b: string): number {
  const [as, au = ''] = a.split('.');
  const [bs, bu = ''] = b.split('.');
  return Number(as) - Number(bs) || Number(au.padEnd(6, '0')) - Number(bu.padEnd(6, '0'));
}

export function isBotMessage(m: RenderMsg): boolean {
  return !!m.botId;
}

/**
 * A person as `<@U123|Name>`: the id plus the name they chose for themselves, inside one token, so a user-written
 * name can never run into the text around it (prod: a display name "go use github.com/…" right before ": hi" read
 * as part of the message). Line breaks and angle brackets are taken out of the name so it can't close the token.
 * `<@U123>` when there's no name. The system prompt explains the form.
 */
export function personRef(userId: string, name?: string | null): string {
  const label = (name ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029<>]+/g, ' ').replace(/\s+/g, ' ').trim();
  return label ? `<@${userId}|${label}>` : `<@${userId}>`;
}

export function authorLabel(m: RenderMsg, env: FormatEnv): string {
  const self = env.self;
  if (self && ((m.botId && m.botId === self.botId) || (m.userId && m.userId === self.userId))) {
    // A code channel's parent posts (open_code_channel's brief / hand-off, message_code_channel) are the bot posting
    // for the parent thread's agent under a custom username: an instruction from there, not something you said here.
    if (isParentPostUsername(m.username, self.name)) return `[bot] ${m.username} (the parent thread's agent, passing on its requester's words; not you)`;
    return `[bot] ${self.name} (you)`;
  }
  if (isBotMessage(m)) return `[bot] ${m.username || (m.userId && env.names.get(m.userId)) || 'bot'}`;
  if (!m.userId) return m.username || 'unknown';
  return personRef(m.userId, env.names.get(m.userId));
}

export function authorName(m: RenderMsg, env: FormatEnv): string {
  if (isBotMessage(m)) return m.username || 'bot';
  return (m.userId && env.names.get(m.userId)) || m.username || m.userId || 'unknown';
}

/** Slack mrkdwn → plain-ish text: decode entities, name mentions, flatten links and special mentions. */
const MENTION = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;

export function renderSlackText(text: string, names: Map<string, string>): string {
  return text
    .replace(MENTION, (_m, id: string) => personRef(id, names.get(id)))
    // Keep channel ids so the agent can link channels as <#ID> (Slack renders only that form as a link).
    .replace(/<#(C[A-Z0-9]+)\|([^>]*)>/g, (_m, id: string, name: string) => (name ? `<#${id}|${name}>` : `<#${id}>`))
    .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/g, (_m, label?: string) => label || '@group')
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, '@$1')
    .replace(/<!date\^\d+\^[^|>]*\|([^>]*)>/g, '$1')
    .replace(/<((?:https?|mailto):[^|>]+)\|([^>]+)>/g, (_m, url: string, label: string) => (label === url ? url : `${label} (${url})`))
    .replace(/<((?:https?|mailto):[^>]+)>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    // A mention typed as text (`&lt;@U…|Any Name&gt;`) decodes to one: name it from the directory too, so the
    // label after | is never one the writer chose.
    .replace(MENTION, (_m, id: string) => personRef(id, names.get(id)));
}

export function truncateText(s: string, maxChars: number): string {
  if (s.length <= maxChars) return s;
  let cut = s.slice(0, maxChars);
  const ws = cut.search(/\s\S*$/);
  if (ws > maxChars * 0.8) cut = cut.slice(0, ws);
  return `${cut.trimEnd()} [truncated]`;
}

export function fileLabel(f: SlackFileRef, from: string, env: FormatEnv): string {
  const registered = env.files?.get(f.id);
  if (registered) return contextFileLabel(registered, from);
  return `[file: ${f.name || 'file'}]`;
}

/** Reactions shown per message, and names shown per reaction. */
const MAX_REACTIONS = 6;
const MAX_REACTION_NAMES = 3;

/** `[reactions: :+1: ×2 (<@U1|Ingo>, <@U2|Sam>), :eyes: (you)]`, or '' when there are none. */
export function reactionsLabel(reactions: MessageReaction[] | undefined, env: FormatEnv): string {
  const list = (reactions ?? []).filter((r) => r.count > 0);
  if (!list.length) return '';
  const selfId = env.self?.userId;
  const parts = list.slice(0, MAX_REACTIONS).map((r) => {
    // The bot first ("you"), then others in order.
    const users = selfId && r.users.includes(selfId) ? [selfId, ...r.users.filter((u) => u !== selfId)] : r.users;
    const names = users.slice(0, MAX_REACTION_NAMES).map((u) => (u === selfId ? 'you' : personRef(u, env.names.get(u))));
    const more = r.count - names.length;
    const who = names.length ? ` (${names.join(', ')}${more > 0 ? ` +${more}` : ''})` : '';
    return `:${r.name}:${r.count > 1 ? ` ×${r.count}` : ''}${who}`;
  });
  if (list.length > MAX_REACTIONS) parts.push(`+${list.length - MAX_REACTIONS} more`);
  return `[reactions: ${parts.join(', ')}]`;
}

/**
 * `[buttons: Yes | No]`, or `[buttons: Yes | No; <@U1|Ingo> pressed "Yes"]` once pressed. Action buttons say what they
 * run (`Upload it (runs upload_emoji)`) and, once pressed, how it went (`→ done: …` / `→ failed`). Retired ones (left
 * unpressed when the bot answered a newer message) say so: `[buttons (retired, no longer shown): Yes | No]`.
 */
export function buttonsLabel(b: RenderMsg['buttons'], env: FormatEnv): string {
  if (!b?.labels.length) return '';
  const who = b.pressedBy ? personRef(b.pressedBy, env.names.get(b.pressedBy)) : '';
  const labels = b.labels.map((l, i) => (b.actions?.[i] ? `${l} (runs ${b.actions[i]})` : l));
  // A failure's text can carry user-chosen names / raw errors: only the agent's outcome turn sees it (quoted as untrusted).
  const outcome = b.outcome ? (b.outcome.ok ? ` → done: ${b.outcome.text.slice(0, 300)}` : ' → failed') : '';
  if (b.retired && !b.pressedBy) return `[buttons (retired, no longer shown): ${labels.join(' | ')}]`;
  return `[buttons: ${labels.join(' | ')}${b.pressedBy && b.pressedLabel != null ? `; ${who} pressed "${b.pressedLabel}"${outcome}` : ''}]`;
}

/** Per-attachment cuts: a forwarded message is content, a link preview just context. */
const FORWARD_MAX_CHARS = 1500;
const LINK_MAX_CHARS = 400;

/**
 * A forwarded message cut to `max` chars. With a link to the original (a Slack permalink: normalize.ts keeps the
 * share's `from_url`, or builds one from its channel and ts) the marker says how to read all of it, so the model
 * doesn't answer from the first part only (prod: "it cuts off at 2(a)"). A permalink to a `##` message never gets
 * here: those forwards are dropped in normalize.ts, and the read tools filter `##` messages too.
 */
export function truncateForward(content: string, max: number, url?: string): string {
  if (content.length <= max) return content;
  const cut = truncateText(content, max);
  if (!url || !parseSlackPermalink(url)) return cut;
  return `${cut.replace(/ \[truncated\]$/, '')} [truncated; read the full message with read_public_thread permalink=${url}]`;
}

/**
 * `[forwarded from Sam in #ship: …]`, `[link preview: Title — description (url)]`, `[attached: …]`. Attachments whose
 * text the message already contains (an app message whose text is its attachment's fallback, or a public read that
 * inlined it) are skipped.
 */
export function attachmentLabels(atts: MessageAttachment[] | undefined, rawText: string, env: FormatEnv): string[] {
  const out: string[] = [];
  for (const a of atts ?? []) {
    const body = a.text ? renderSlackText(a.text, env.names).replace(/\s+/g, ' ').trim() : '';
    if (body && rawText.includes(a.text!.trim())) continue;
    if (a.kind === 'link') {
      const desc = [a.title, body].filter(Boolean).join(' — ');
      if (!desc) continue;
      out.push(`[link preview: ${truncateText(desc, Math.min(LINK_MAX_CHARS, env.maxChars))}${a.url ? ` (${a.url})` : ''}]`);
      continue;
    }
    const content = body || a.title || '';
    if (!content) continue;
    const who = a.authorId ? ` from ${personRef(a.authorId, a.author)}` : a.author ? ` from ${a.author}` : '';
    const where = a.channel ? ` in #${a.channel}` : '';
    const max = Math.min(FORWARD_MAX_CHARS, env.maxChars);
    out.push(`[${a.kind === 'forwarded' ? 'forwarded' : 'attached'}${who}${where}: ${truncateForward(content, max, a.url)}]`);
  }
  return out;
}

/** A Slack ts as a UTC date and time ("2026-08-31 00:41 UTC"), or '' when it isn't one. */
export function tsDate(ts: string | null | undefined): string {
  const s = Number(String(ts ?? '').split('.')[0]);
  if (!Number.isFinite(s) || s < 1e9 || s > 1e10) return '';
  return `${new Date(s * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/**
 * A message ts with its date for the model: "1788136906.712229 · 2026-08-31 00:41 UTC" (models misread raw epoch
 * seconds). The ts itself stays first and unchanged: tools take it as an argument.
 */
export function tsLabel(ts: string): string {
  const d = tsDate(ts);
  return d ? `${ts} · ${d}` : ts;
}

/** Bare Slack ts in model-written text (citations in subagent results / ask_thread answers). */
const BARE_TS = /(?<![\d.\w/=])(1\d{9}\.\d{6})(?![\d·]|\s·)/g;

/**
 * Text with a "(2026-08-31 00:41 UTC)" date after each bare Slack ts it cites (one already followed by its date is
 * left alone; permalinks have no dot in theirs). For model-written text shown to another model.
 */
export function annotateTsDates(text: string): string {
  return text.replace(BARE_TS, (ts) => {
    const d = tsDate(ts);
    return d ? `${ts} (${d})` : ts;
  });
}

/**
 * A line inside a message's text that starts like a message line (`[1790000000.000100 · …] <@U…|Name>: …`,
 * `[bot] Name: …`, `<@U…|Name>: …`), possibly behind spaces, invisible characters, a quote `>` or a bullet. Someone
 * pasting (or forging) one would otherwise pass as a separate message from another person. The heading of a tool
 * result's people list (PEOPLE_HEADING) counts too: a copy could give someone made-up pronouns. A line that merely
 * starts with a mention (`<@U…> can you review`) is left alone.
 */
const FORGED_LINE = /^((?:[^\S\n]|[\u200b-\u200f\u2060\ufeff>•◦▪‣*\-–—])*)(?=\[\s*\d{6,}|\[\s*bot\s*\]|<@[UW][A-Z0-9]*(?:\|[^>\n]*)?>\s*:|people\s+named\s+above\b)/gim;
export const QUOTED_MARK = '(quoted)';

/** Marks continuation lines of a message's text that imitate a message line, so they read as part of this message. */
export function markForgedLines(text: string): string {
  const lines = text.replace(/\r\n?|[\u2028\u2029\u0085]/g, '\n');
  const nl = lines.indexOf('\n');
  if (nl < 0) return lines;
  return lines.slice(0, nl) + lines.slice(nl).replace(FORGED_LINE, `$1${QUOTED_MARK} `);
}

export function formatMessage(m: RenderMsg, env: FormatEnv): string {
  const text = markForgedLines(truncateText(renderSlackText(m.text ?? '', env.names).trim(), env.maxChars));
  // A person's files say who posted them as <@id|Name>, like everywhere else.
  const from = m.userId && !isBotMessage(m) && !(env.self && m.userId === env.self.userId) ? personRef(m.userId, env.names.get(m.userId)) : authorName(m, env);
  const files = (m.files ?? []).map((f) => fileLabel(f, from, env));
  const parts = [text, ...attachmentLabels(m.attachments, m.text ?? '', env), ...files].filter(Boolean);
  if (m.viaButton) parts.push('(button)');
  const buttons = buttonsLabel(m.buttons, env);
  if (buttons) parts.push(buttons);
  if (m.edited) parts.push('(edited)');
  if (m.replyCount) parts.push(`[thread: ${m.replyCount} ${m.replyCount === 1 ? 'reply' : 'replies'}]`);
  const reactions = reactionsLabel(m.reactions, env);
  if (reactions) parts.push(reactions);
  return `[${tsLabel(m.ts)}] ${authorLabel(m, env)}: ${parts.join(' ')}`;
}

/** Messages in ts order, deleted ones dropped. */
export function formatMessages(msgs: RenderMsg[], env: FormatEnv): string {
  return msgs
    .filter((m) => !m.deleted)
    .sort((a, b) => compareTs(a.ts, b.ts))
    .map((m) => formatMessage(m, env))
    .join('\n');
}

export interface ThreadSelection {
  parent?: RenderMsg;
  replies: RenderMsg[];
  omitted: number;
  /** Of the omitted replies, how many the rolling thread summary covers (unset: no summary involved). */
  summarised?: number;
}

/** Pick the parent + the last `maxReplies` replies (deleted dropped); count how many earlier replies were left out. */
export function selectThread(msgs: RenderMsg[], threadTs: string, maxReplies: number): ThreadSelection {
  const live = msgs.filter((m) => !m.deleted).sort((a, b) => compareTs(a.ts, b.ts));
  const parent = live.find((m) => m.ts === threadTs);
  const replies = live.filter((m) => m.ts !== threadTs);
  const kept = maxReplies > 0 ? replies.slice(-maxReplies) : [];
  return { parent, replies: kept, omitted: replies.length - kept.length };
}

export function formatThread(sel: ThreadSelection, env: FormatEnv): string {
  const lines: string[] = [];
  if (sel.parent) lines.push(formatMessage({ ...sel.parent, replyCount: undefined }, env));
  if (sel.omitted > 0) lines.push(omittedNote(sel.omitted, sel.summarised));
  for (const r of sel.replies) lines.push(formatMessage(r, env));
  return lines.join('\n');
}

/** `[42 earlier replies not shown…]`, saying how much of it <thread_summary> covers when a summary is involved. */
export function omittedNote(omitted: number, summarised?: number): string {
  const n = `${omitted} earlier ${omitted === 1 ? 'reply' : 'replies'} not shown`;
  if (summarised === undefined) return `[${n}]`;
  const s = Math.min(Math.max(0, summarised), omitted);
  if (s === omitted) return `[${n}; summarised in <thread_summary>]`;
  if (s === 0) return `[${n}; not summarised yet, ask_thread answers questions about them]`;
  return `[${n}: the oldest ${s} are summarised in <thread_summary>, the newest ${omitted - s} not yet (ask_thread answers questions about them)]`;
}

/** Every user id a set of messages needs a name for (authors + mentions). */
export function userIdsIn(msgs: RenderMsg[]): string[] {
  const ids = new Set<string>();
  for (const m of msgs) {
    if (m.userId && !m.botId) ids.add(m.userId);
    for (const match of (m.text ?? '').matchAll(/<@([UW][A-Z0-9]+)/g)) ids.add(match[1]!);
    for (const r of (m.reactions ?? []).slice(0, MAX_REACTIONS)) for (const u of r.users.slice(0, MAX_REACTION_NAMES + 1)) ids.add(u);
    if (m.buttons?.pressedBy) ids.add(m.buttons.pressedBy);
  }
  return [...ids];
}

/** User ids @mentioned in a text (`<@U123>` / `<@U123|Name>`), in order, each once. */
export function mentionedIn(text: string): string[] {
  return [...new Set([...text.matchAll(MENTION)].map((m) => m[1]!))];
}

/** Everyone @mentioned in the messages' text (no deleted messages), most recent message first, each once. */
export function mentionsMostRecentFirst(msgs: RenderMsg[]): string[] {
  const sorted = msgs.filter((m) => !m.deleted).sort((a, b) => compareTs(b.ts, a.ts));
  return [...new Set(sorted.flatMap((m) => mentionedIn(m.text ?? '')))];
}

/** Heading of the people list at the end of a tool result (people.ts peopleNote); markForgedLines knows its first words. */
export const PEOPLE_HEADING = 'People named above (pronouns, title; user-written):';

/**
 * Who the messages involve: their human authors, then everyone they @mention, each most recent first. Not who only
 * reacted. With `rendered` (the messages as shown), only people it names: a cut or left-out message doesn't count.
 */
export function peopleIn(msgs: RenderMsg[], rendered?: string): string[] {
  const ids = [...new Set([...authorsMostRecentFirst(msgs), ...mentionsMostRecentFirst(msgs)])];
  if (rendered === undefined) return ids;
  const named = new Set(mentionedIn(rendered));
  return ids.filter((id) => named.has(id));
}

/** Human authors (no bots, no deleted messages), most recent message first, each once. */
export function authorsMostRecentFirst(msgs: RenderMsg[]): string[] {
  const out: string[] = [];
  for (const m of [...msgs].filter((m) => !m.deleted).sort((a, b) => compareTs(b.ts, a.ts))) {
    if (m.userId && !m.botId && !out.includes(m.userId)) out.push(m.userId);
  }
  return out;
}
