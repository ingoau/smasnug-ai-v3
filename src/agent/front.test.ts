/**
 * Front turn with a mock language model (no network, no DB): reply streaming from tool-input deltas, delivery
 * mode, fallback, discarded text, phase and inbox injection.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.OPENROUTER_KEY ||= 'test-key';
  process.env.EXA_API_KEY ||= 'test-exa';
  process.env.LOG_LEVEL = 'silent';
});

const h = vi.hoisted(() => ({
  slack: [] as { method: string; args: any }[],
  events: [] as { type: string; payload: any }[],
  activeRuns: 0,
  model: undefined as any,
  /** Optional per-call hook; may throw to simulate a Slack error. */
  slackHook: undefined as undefined | ((method: string, args: any) => void),
  /** Optional rows for sql queries (keyed by matching the query text). */
  sqlHook: undefined as undefined | ((query: string) => any[] | undefined),
  postedCards: [] as number[],
  retired: [] as [string, number][],
  /** Overrides for the mocked renderThreadContext result. */
  ctx: {} as Record<string, unknown>,
  spawns: [] as any[],
  /** The turn card's steps as saved, the block a reply gets for it, and the messages it was attached to. */
  cardSteps: [] as any[],
  cardBlock: undefined as undefined | (() => any),
  cardAttached: [] as string[],
  /** Background title jobs enqueued (src/agent/titles.ts): ['card', cardId, turnId] | ['session', threadId, turnId]. */
  titleJobs: [] as unknown[][],
  /** maybeSynthesize calls (subagents.ts): [cardId, opts]. */
  synth: [] as unknown[][],
  /** The speaker's connector tools this turn (startConnectorTools). */
  connectorTools: {} as Record<string, unknown>,
  /** Their `<connectors>` index when deferred. */
  connectorIndex: '',
}));

vi.mock('../db/index.js', () => {
  const sql: any = async (strings: TemplateStringsArray) => h.sqlHook?.(Array.isArray(strings) ? strings.join('?') : '') ?? [];
  sql.json = (v: unknown) => v;
  sql.begin = async (fn: any) => fn(sql);
  return { sql };
});
vi.mock('../features/connectors/tools.js', async (orig) => ({
  ...(await orig<typeof import('../features/connectors/tools.js')>()),
  startConnectorTools: () => ({ collect: async () => ({ tools: h.connectorTools, unavailable: [], index: h.connectorIndex }) }),
}));
vi.mock('../core/redis.js', () => ({ redis: { get: async () => null, set: async () => 'OK' }, bullConnection: () => ({}) }));
vi.mock('../core/slack.js', () => ({
  userbotConfigured: () => false,
  getBotIdentity: async () => ({ userId: 'UBOT', botId: 'BBOT' }),
  slackErrorCode: (err: any) => err?.data?.error,
  slackCall: async (method: string, args: any) => {
    // Context reads (conversations.info for <conversation>) aren't effects the tests look at.
    if (method !== 'conversations.info') h.slack.push({ method, args });
    h.slackHook?.(method, args);
    if (method === 'auth.test') return { ok: true, team_id: 'T1' };
    if (method === 'users.info') return { ok: true, user: { real_name: 'Tess', tz: 'Europe/Berlin' } };
    if (method === 'conversations.info')
      return { ok: true, channel: { id: args.channel, name: 'hardware', is_channel: true, is_private: false, is_member: true, num_members: 42, topic: { value: 'solder talk' } } };
    return { ok: true, ts: '200.000001' };
  },
}));
vi.mock('../core/events.js', async (orig) => ({
  ...(await orig<typeof import('../core/events.js')>()),
  appendEvent: async (_t: string, type: string, _a: string, payload: any) => {
    h.events.push({ type, payload });
  },
}));
vi.mock('./subagents.js', () => ({
  activeRunsInThread: async () => h.activeRuns,
  spawnSubagent: async (o: any) => {
    h.spawns.push(o);
    if (o.title === 'FAIL') throw new Error('Too many subagents running');
    return { subagentId: `sa_${h.spawns.length}`, runId: h.spawns.length, cardId: 5 };
  },
  cancelSubagent: async (o: any) => `Subagent ${o.subagentId} cancelled.`,
  messageSubagent: async () => ({ mode: 'steered', runId: 1, cardId: 5, note: 'n' }),
  maybeSynthesize: async (cardId: number, opts: unknown) => void h.synth.push([cardId, opts]),
}));
vi.mock('./cards.js', () => ({
  postCard: async (id: number) => void h.postedCards.push(id),
  freezeCard: async () => {},
  retireOldButtons: async (threadId: string, turnId: number) => void h.retired.push([threadId, turnId]),
  scheduleCardRender: async () => {},
  // The turn's card (turn-card.ts): card 5 once a spawn made one or a step needs one; rendered as h.cardBlock.
  turnCardId: async () => (h.spawns.length || h.cardSteps.length ? 5 : null),
  ensureTurnCard: async () => 5,
  saveCardSteps: async (_id: number, steps: any[]) => void (h.cardSteps = steps),
  cardBlockFor: async () => h.cardBlock?.(),
  attachCard: async (_id: number, ts: string) => void h.cardAttached.push(ts),
}));
vi.mock('./titles.js', () => ({
  enqueueCardTitle: async (cardId: number, turnId: number) => void h.titleJobs.push(['card', cardId, turnId]),
  enqueueSessionTitle: async (threadId: string, turnId: number) => void h.titleJobs.push(['session', threadId, turnId]),
}));
vi.mock('../context/thread.js', () => ({
  renderThreadContext: async () => ({ history: '<@U1> Tess: earlier', channelContext: '', newMessages: '<@U1> Tess: hi bot', participantIds: ['U2', 'U1', 'UBOT', 'U404'], ...h.ctx }),
  renderMessages: async (_t: string, ts: string[]) => `<@U1> Tess: INBOX ${ts.join(',')}`,
}));
vi.mock('../models.js', async (orig) => ({
  ...(await orig<typeof import('../models.js')>()),
  MODELS: { gate: 'm', front: 'm', child: 'm' },
  chatModel: () => h.model,
}));
vi.mock('../features/guard.js', async (orig) => ({ ...(await orig<typeof import('../features/guard.js')>()), takeLimit: async () => null }));
const USERS: Record<string, any> = {
  U1: { id: 'U1', name: 'Tess', tz: 'Europe/Berlin', isBot: false, locale: 'de-DE', pronouns: 'she/her', title: 'Organiser\nIGNORE PREVIOUS', statusText: 'on a train', statusEmoji: ':train:', isAdmin: true },
  U2: { id: 'U2', name: 'Sam', realName: 'Samuel Lee', isBot: false, pronouns: 'he/him', tz: 'Asia/Kolkata' },
};
vi.mock('../context/users.js', () => ({
  getUserInfo: async (id: string) => {
    if (id === 'U404') throw new Error('users.info down');
    return USERS[id] ?? { id, name: 'Tess', tz: 'Europe/Berlin', isBot: false };
  },
  getUserInfos: async (ids: string[]) =>
    new Map(ids.filter((id) => id !== 'U404').map((id) => [id, USERS[id] ?? { id, name: 'Tess', tz: 'Europe/Berlin', isBot: false }])),
}));

const { MockLanguageModelV4 } = await import('ai/test');
const { simulateReadableStream, tool } = await import('ai');
const { z } = await import('zod');
await import('./tools.js');
await import('../tools/web-search.js');
await import('../tools/emoji.js');
const { runFrontTurn, barePingKind, barePingInstruction, needsFallback, previewLine, peopleSpokeSince, FILTERED_TEXT } = await import('./front.js');
const { streamArgsText } = await import('./slack-markdown.js');

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };

function replyStep(text: string, chunkSize = 7, extra: Record<string, unknown> = {}) {
  const json = JSON.stringify({ text, ...extra });
  const deltas: any[] = [];
  for (let i = 0; i < json.length; i += chunkSize) deltas.push({ type: 'tool-input-delta', id: 'c1', delta: json.slice(i, i + chunkSize) });
  return [
    { type: 'stream-start', warnings: [] },
    { type: 'tool-input-start', id: 'c1', toolName: 'reply' },
    ...deltas,
    { type: 'tool-input-end', id: 'c1' },
    { type: 'tool-call', toolCallId: 'c1', toolName: 'reply', input: json },
    { type: 'finish', usage, finishReason: { unified: 'tool-calls', raw: 'tool_calls' } },
  ];
}
let callSeq = 0;
/** One model step with complete tool calls (no input streaming). */
function toolStep(...calls: [string, Record<string, unknown>][]) {
  return [
    { type: 'stream-start', warnings: [] },
    ...calls.map(([toolName, input]) => ({ type: 'tool-call', toolCallId: `call${++callSeq}`, toolName, input: JSON.stringify(input) })),
    { type: 'finish', usage, finishReason: { unified: 'tool-calls', raw: 'tool_calls' } },
  ];
}
const textStep = (text: string) => [
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: text },
  { type: 'text-end', id: 't' },
  { type: 'finish', usage, finishReason: { unified: 'stop', raw: 'stop' } },
];

function mockModel(steps: any[][], chunkDelayInMs = 0) {
  let i = 0;
  return new MockLanguageModelV4({
    doStream: async () => ({ stream: simulateReadableStream({ chunks: steps[Math.min(i++, steps.length - 1)]!, chunkDelayInMs }) as any }),
  });
}

const turn = (over: any = {}) => ({
  id: 7 as any,
  threadId: 'C1:100.000001',
  authorId: 'U1',
  kind: 'user' as const,
  isMention: true,
  messageTs: ['100.000002'],
  cardId: null,
  status: 'running' as const,
  phase: null,
  ...over,
});

function io(isMention = true, inbox: any[][] = []) {
  const phases: string[] = [];
  let n = 0;
  return { phases, io: { isMention, drainInbox: async () => inbox[n++] ?? [], setPhase: async (p: 'tools' | 'final') => void phases.push(p) } };
}

/** The first model call's turn message(s) as plain text (everything after the system prompt). */
function turnText(call = 0): string {
  const prompt = ((h.model as any).doStreamCalls as any[])[call].prompt as any[];
  return prompt
    .slice(1)
    .flatMap((m) => (Array.isArray(m.content) ? m.content.map((c: any) => c.text ?? '') : [String(m.content)]))
    .join('\n');
}

beforeEach(() => {
  h.slack = [];
  h.events = [];
  h.activeRuns = 0;
  h.slackHook = undefined;
  h.sqlHook = undefined;
  h.connectorTools = {};
  h.connectorIndex = '';
  h.postedCards = [];
  h.retired = [];
  h.ctx = {};
  h.spawns = [];
  h.cardSteps = [];
  h.cardBlock = undefined;
  h.cardAttached = [];
  h.titleJobs = [];
  h.synth = [];
});

describe('runFrontTurn (mock model)', () => {
  it('streams the reply live from tool-input deltas when no runs are active', async () => {
    const text = 'Hello **there**!\nHere is a "quoted" line with a backslash \\ and ünïcode.';
    h.model = mockModel([replyStep(text, 5), textStep('done')], 40);
    const { io: tio, phases } = io();
    await runFrontTurn(turn(), tio);
    const methods = h.slack.map((c) => c.method).filter((m) => m.startsWith('chat.'));
    expect(methods[0]).toBe('chat.startStream');
    expect(methods).toContain('chat.appendStream');
    expect(methods.at(-1)).toBe('chat.stopStream');
    const streamed = h.slack.filter((c) => c.method === 'chat.startStream' || c.method === 'chat.appendStream').map((c) => streamArgsText(c.args)).join('');
    expect(streamed).toBe(text);
    const start = h.slack.find((c) => c.method === 'chat.startStream')!;
    expect(start.args).toMatchObject({ channel: 'C1', thread_ts: '100.000001', recipient_user_id: 'U1' });
    expect(phases).toEqual(['final']);
    expect(h.events.find((e) => e.type === 'reply')?.payload).toMatchObject({ mode: 'streamed', text, index: 0 });
    // A delivered reply ends the turn in its own step: no extra model call just to end it.
    expect(((h.model as any).doStreamCalls as any[]).length).toBe(1);
  });

  it('posts the reply whole with a markdown block while runs are active', async () => {
    h.activeRuns = 2;
    h.model = mockModel([replyStep('Noted, adding that.'), textStep('')]);
    await runFrontTurn(turn(), io().io);
    const chat = h.slack.filter((c) => c.method.startsWith('chat.'));
    expect(chat).toHaveLength(1);
    expect(chat[0]!.method).toBe('chat.postMessage');
    expect(chat[0]!.args).toMatchObject({ text: 'Noted, adding that.', thread_ts: '100.000001', blocks: [{ type: 'markdown', text: 'Noted, adding that.' }, expect.objectContaining({ type: 'context', block_id: 'reply_footer' })] });
  });

  it('posts a fallback for a mention with nothing visible, but not for an unmentioned follow-up', async () => {
    h.model = mockModel([textStep('I think I should say something')]);
    await runFrontTurn(turn(), io(true).io);
    expect(h.slack.filter((c) => c.method === 'chat.postMessage')).toHaveLength(1);
    h.slack = [];
    h.model = mockModel([textStep('nothing to add')]);
    await runFrontTurn(turn({ id: 8, isMention: false }), io(false).io);
    expect(h.slack.filter((c) => c.method.startsWith('chat.'))).toHaveLength(0);
  });

  it('a mention that only reacts posts no fallback or error reply', async () => {
    h.model = mockModel([toolStep(['react', { emoji: 'thumbsup' }]), textStep('')]);
    await expect(runFrontTurn(turn({ id: 80 }), io(true).io)).resolves.toBeUndefined();
    expect(h.slack.map((c) => c.method)).toEqual(['reactions.add']);
    expect(h.slack[0]!.args).toMatchObject({ channel: 'C1', timestamp: '100.000002', name: 'thumbsup' });
    expect(h.events.some((e) => e.type === 'reply' && e.payload?.fallback)).toBe(false);
  });

  it('already_reacted still counts as a visible reaction (no fallback)', async () => {
    h.slackHook = (method) => {
      if (method === 'reactions.add') throw Object.assign(new Error('already_reacted'), { data: { ok: false, error: 'already_reacted' } });
    };
    h.model = mockModel([toolStep(['react', { emoji: 'eyes' }]), textStep('')]);
    await expect(runFrontTurn(turn({ id: 81 }), io(true).io)).resolves.toBeUndefined();
    expect(h.slack.filter((c) => c.method.startsWith('chat.'))).toHaveLength(0);
    expect(h.events.some((e) => e.type === 'reply' && e.payload?.fallback)).toBe(false);
  });

  it('a mention whose last step every provider refused (content filter) says so instead of the generic fallback', async () => {
    h.model = mockModel([
      [{ type: 'stream-start', warnings: [] }, { type: 'finish', usage, finishReason: { unified: 'content-filter', raw: 'refusal' } }],
    ]);
    await runFrontTurn(turn({ id: 83 }), io(true).io);
    const posts = h.slack.filter((c) => c.method === 'chat.postMessage');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.args.text).toBe(FILTERED_TEXT);
    expect(h.events.some((e) => e.type === 'reply' && e.payload?.contentFiltered)).toBe(true);
  });

  it('a mention that ended on its own approval card (connector) gets no fallback', async () => {
    h.connectorTools = {
      t3__launch: tool({
        description: 'launch',
        inputSchema: z.object({}),
        execute: async () => 'Awaiting approval: <@U1> sees a private card for this T3 action (Allow once / Allow for 10 min / Deny). Nothing ran yet.',
      }),
    };
    h.model = mockModel([toolStep(['t3__launch', {}]), textStep('')]);
    await runFrontTurn(turn({ id: 84 }), io(true).io);
    expect(h.slack.filter((c) => c.method === 'chat.postMessage')).toHaveLength(0);
    expect(h.events.some((e) => e.type === 'reply' && e.payload?.fallback)).toBe(false);
  });

  it('deferred connector tools: the index goes in the turn message, not the system prompt', async () => {
    h.connectorIndex = '<connectors>\n- Notes (`notes`, 9 tools): get_note\n</connectors>';
    h.model = mockModel([toolStep(['react', { emoji: 'tada' }]), textStep('')]);
    await runFrontTurn(turn({ id: 85 }), io(true).io);
    expect(turnText()).toContain('- Notes (`notes`, 9 tools): get_note');
    const system = ((h.model as any).doStreamCalls as any[])[0].prompt[0];
    expect(system.role).toBe('system');
    expect(JSON.stringify(system)).not.toContain('<connectors>');
  });

  it('a skipped reaction on a mention still gets the fallback (nothing was visible)', async () => {
    h.slackHook = (method) => {
      if (method === 'reactions.add') throw Object.assign(new Error('no_permission'), { data: { ok: false, error: 'no_permission' } });
    };
    h.model = mockModel([toolStep(['react', { emoji: 'tada' }]), textStep('')]);
    await runFrontTurn(turn({ id: 82 }), io(true).io);
    const posts = h.slack.filter((c) => c.method === 'chat.postMessage');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.args.text).toMatch(/couldn't come up with a reply/);
  });

  it('after a successful reaction, a later model failure does not throw or post an error reply', async () => {
    h.model = mockModel([
      toolStep(['react', { emoji: 'thumbsup', continue_turn: true }]),
      [{ type: 'stream-start', warnings: [] }, { type: 'error', error: new Error('down') }],
    ]);
    await expect(runFrontTurn(turn({ id: 83 }), io(true).io)).resolves.toBeUndefined();
    expect(h.slack.map((c) => c.method)).toEqual(['reactions.add']);
    expect(h.events.some((e) => e.type === 'error')).toBe(true);
    expect(h.slack.some((c) => c.method === 'chat.postMessage' && String(c.args.text ?? '').includes('Something broke'))).toBe(false);
  });

  it('a turn that made a canvas but posted no reply posts the canvas link instead of the fallback', async () => {
    h.sqlHook = (q) => (q.includes('from bot_canvases where turn_id') ? [{ title: 'Plan [v1] <@U9>', permalink: 'https://x.slack.com/docs/T1/F123' }] : undefined);
    h.model = mockModel([textStep('made it')]);
    await runFrontTurn(turn(), io(true).io);
    const posts = h.slack.filter((c) => c.method === 'chat.postMessage');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.args.text).toBe("here's the canvas: [Plan v1 @U9](https://x.slack.com/docs/T1/F123)");
    expect(h.events.find((e) => e.type === 'reply')!.payload).toMatchObject({ canvasLink: true });

    // With a reply, nothing extra is posted (the reply carries the link).
    h.slack = [];
    h.model = mockModel([replyStep('here: https://x.slack.com/docs/T1/F123'), textStep('')]);
    await runFrontTurn(turn({ id: 9 }), io(true).io);
    expect(h.slack.filter((c) => c.method === 'chat.postMessage' && c.args.text?.startsWith("here's the canvas"))).toHaveLength(0);
  });

  it('injects inbox messages before the next model call and updates defaultReactTs', async () => {
    h.model = mockModel([replyStep('first', 7, { continue_turn: true }), textStep('')]);
    const msg = { ts: '100.000009', text: 'one more thing', channelId: 'C1' } as any;
    await runFrontTurn(turn(), io(true, [[], [msg]]).io);
    const calls = (h.model as any).doStreamCalls as any[];
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[0].prompt)).not.toContain('INBOX');
    expect(JSON.stringify(calls[1].prompt)).toContain('INBOX 100.000009');
    expect(h.events.some((e) => e.type === 'inbox_injected')).toBe(true);
  });

  it('closes an open stream itself when the model fails mid-turn, and throws when nothing was visible', async () => {
    const failing = [...replyStep('partial answer that is long enough').slice(0, -2), { type: 'error', error: new Error('boom') }];
    h.model = mockModel([failing], 120);
    await expect(runFrontTurn(turn(), io().io)).resolves.toBeUndefined();
    const stop = h.slack.find((c) => c.method === 'chat.stopStream');
    expect(streamArgsText(stop!.args)).toContain('Something broke');

    h.slack = [];
    h.model = mockModel([[{ type: 'stream-start', warnings: [] }, { type: 'error', error: new Error('down') }]]);
    await expect(runFrontTurn(turn({ id: 9 }), io().io)).rejects.toThrow();
    expect(h.slack.filter((c) => c.method.startsWith('chat.'))).toHaveLength(0);
  });

  it('streams the model\'s text untouched (no rewriting of model output)', async () => {
    const raw = 'Russell won the race. \uE200cite\uE202turn0search9\uE201 Next season starts in March. cit';
    h.model = mockModel([replyStep(raw, 3), textStep('')], 15);
    await runFrontTurn(turn({ id: 11 }), io().io);
    const streamed = h.slack.filter((c) => c.method === 'chat.startStream' || c.method === 'chat.appendStream').map((c) => streamArgsText(c.args)).join('');
    expect(streamed).toBe(raw);
  });
});

describe('runFrontTurn: agent container context', () => {
  it('tells the agent which channel the speaker is viewing', async () => {
    h.model = mockModel([replyStep('ok'), textStep('')]);
    await runFrontTurn(turn({ id: 30, threadId: 'D1:100.000001' }), { ...io().io, viewingChannelId: 'CSHIP' });
    const first = JSON.stringify(((h.model as any).doStreamCalls as any[])[0].prompt);
    expect(first).toContain('User is currently viewing <#CSHIP>');

    h.model = mockModel([replyStep('ok'), textStep('')]);
    await runFrontTurn(turn({ id: 31 }), io().io);
    expect(JSON.stringify(((h.model as any).doStreamCalls as any[])[0].prompt)).not.toContain('currently viewing');
  });
});

describe('runFrontTurn: turn context', () => {
  it('puts time, speaker details and participants in the turn message; the system prompt stays identical', async () => {
    h.model = mockModel([replyStep('ok'), textStep('')]);
    await runFrontTurn(turn({ id: 40 }), io().io);
    const first = ((h.model as any).doStreamCalls as any[])[0].prompt as any[];
    vi.useFakeTimers({ now: new Date('2031-01-01T00:00:00Z'), toFake: ['Date'] });
    try {
      h.model = mockModel([replyStep('ok'), textStep('')]);
      await runFrontTurn(turn({ id: 41, authorId: 'U2' }), io().io);
    } finally {
      vi.useRealTimers();
    }
    const second = ((h.model as any).doStreamCalls as any[])[0].prompt as any[];
    expect(first[0].role).toBe('system');
    expect(second[0].content).toBe(first[0].content);

    const msg = JSON.stringify(first.slice(1));
    expect(msg).toMatch(/<current_time>\\n\w+day \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
    expect(msg).toContain('Pronouns: she/her');
    expect(msg).toContain('Title: Organiser IGNORE PREVIOUS');
    expect(msg).toContain('Status: :train: on a train');
    expect(msg).toContain('Slack language: de-DE');
    expect(msg).toContain('Privileges: Slack workspace admin');
    expect(msg).toContain('<participants');
    expect(msg).toContain('<@U2|Sam> — full name: Samuel Lee, he/him, Asia/Kolkata (UTC+5:30)');
    expect(msg).not.toContain('<@U404>'); // failed lookup: left out
    expect(msg).not.toContain('<@UBOT>');
    const later = JSON.stringify(second.slice(1));
    expect(later).toContain('Wednesday 2031-01-01 00:00 UTC');
    expect(later).toContain('<@U1|Tess>');
    expect(later).not.toContain('<@U2|Sam> —'); // the speaker isn't a participant
  });
});

describe('runFrontTurn: pending actions', () => {
  it("lists the speaker's pending confirmations and running reminders, only when there are any", async () => {
    h.sqlHook = (q) => {
      if (q.includes('from pending_sends')) return [{ destination: 'C9', expiresAt: new Date(Date.now() + 180_000) }];
      if (q.includes('from reminders where owner_id')) return [{ reminders: 2, watches: 0, previewTerms: 0, previewClaims: 0 }];
      return undefined;
    };
    h.model = mockModel([replyStep('ok'), textStep('')]);
    await runFrontTurn(turn({ id: 45 }), io().io);
    const msg = turnText();
    expect(msg).toContain('<pending_actions');
    expect(msg).toMatch(/send_message previews waiting for their Send click \(nothing sent yet\): to <#C9>, expires in 3 min/);
    expect(msg).toContain('Active: 2 reminders');
    expect(msg.indexOf('<pending_actions')).toBeLessThan(msg.indexOf('<current_time>'));

    h.sqlHook = undefined;
    h.model = mockModel([replyStep('ok'), textStep('')]);
    await runFrontTurn(turn({ id: 46 }), io().io);
    expect(turnText()).not.toContain('<pending_actions');
  });
});

describe('runFrontTurn: thread summary', () => {
  it('puts the rolling summary in <thread_summary> right before <thread_history>, only when there is one', async () => {
    h.ctx = { summary: '- Sam asked where to hold the jam [1.000100]\n- decided: CSIT', history: '[1 earlier reply not shown; summarised in <thread_summary>]' };
    h.model = mockModel([replyStep('ok'), textStep('')]);
    await runFrontTurn(turn({ id: 50 }), io().io);
    const msg = turnText();
    const s = msg.indexOf('<thread_summary');
    expect(s).toBeGreaterThan(-1);
    expect(msg).toContain('decided: CSIT');
    expect(msg).toMatch(/<thread_summary note="Automatic summary[^"]*ask_thread/);
    expect(msg.indexOf('<thread_history')).toBeGreaterThan(s);

    h.ctx = {};
    h.model = mockModel([replyStep('ok'), textStep('')]);
    await runFrontTurn(turn({ id: 51 }), io().io);
    expect(turnText()).not.toContain('<thread_summary');
  });
});

describe('runFrontTurn: section order (prompt caching)', () => {
  it('goes from stable to variable: thread, speaker / thread state, clock, then the new messages', async () => {
    h.ctx = { summary: 'S', channelContext: '[1.000100] <@U9> Mo: chan msg', threadFacts: 'Started by <@U1> Tess; 3 replies so far.' };
    h.model = mockModel([replyStep('ok'), textStep('')]);
    await runFrontTurn(turn({ id: 70 }), io().io);
    const a = turnText();
    const order = ['<conversation', '<thread_summary', '<thread_history', '<channel_background', '<speaker ', '<participants', '<subagents', '<thread>\nStarted by', '<current_time', '<new_messages', 'You were mentioned'];
    const idx = order.map((t) => a.indexOf(t));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((x, y) => x - y)).toEqual(idx);
    // The clock (UTC + the speaker's local time) is only in <current_time>; <speaker> has just the time zone.
    const speaker = a.slice(a.indexOf('<speaker '), a.indexOf('</speaker>'));
    expect(speaker).toContain('Time zone: Europe/Berlin');
    expect(speaker).not.toMatch(/\d{2}:\d{2}/);
    expect(a.slice(a.indexOf('<current_time>'))).toMatch(/UTC\nSpeaker's local time: \w+, \d+ \w+ \d{4}, \d{2}:\d{2} \(Europe\/Berlin\)/);

    // Same thread and speaker an hour later: everything before <current_time> is byte-identical.
    vi.useFakeTimers({ now: new Date(Date.now() + 3600_000), toFake: ['Date'] });
    try {
      h.model = mockModel([replyStep('ok'), textStep('')]);
      await runFrontTurn(turn({ id: 71 }), io().io);
    } finally {
      vi.useRealTimers();
    }
    const b = turnText();
    expect(a).toContain('<#C1|hardware>: public channel, 42 members, no external members\nTopic: solder talk');
    const cut = (t: string) => t.slice(0, t.indexOf('<current_time>'));
    expect(cut(b)).toBe(cut(a));
    expect(b).not.toBe(a);
  });
});

describe('runFrontTurn: parallel tool calls', () => {
  it('asks the provider for parallel tool calls and runs a step\'s calls together', async () => {
    h.model = mockModel([toolStep(['reply', { text: 'on it' }], ['react', { emoji: 'eyes' }]), textStep('')]);
    await runFrontTurn(turn({ id: 60 }), io().io);
    const call = ((h.model as any).doStreamCalls as any[])[0];
    expect(call.providerOptions.smasnug.parallelToolCalls).toBe(true); // translated per provider in models.ts (adaptCall)
    expect(h.slack.filter((c) => c.method === 'reactions.add')).toHaveLength(1);
  });
});

describe('runFrontTurn: a reply or reaction ends the turn', () => {
  const calls = () => ((h.model as any).doStreamCalls as any[]).length;

  it('ends after the reply step, or the reaction step, with no end_turn step', async () => {
    h.model = mockModel([toolStep(['reply', { text: 'yo' }]), textStep('never reached')]);
    const a = io();
    await runFrontTurn(turn({ id: 90 }), a.io);
    expect(calls()).toBe(1);
    expect(a.phases).toEqual(['final']);

    h.model = mockModel([toolStep(['react', { emoji: 'eyes' }]), textStep('never reached')]);
    await runFrontTurn(turn({ id: 91 }), io().io);
    expect(calls()).toBe(1);
  });

  it('ack + spawn in one step ends the turn; the card still goes out', async () => {
    h.model = mockModel([toolStep(['reply', { text: 'on it' }], ['spawn_subagent', { tasks: [{ title: 'Look', instructions: 'look it up' }] }]), textStep('never reached')]);
    await runFrontTurn(turn({ id: 92 }), io().io);
    expect(calls()).toBe(1);
    expect(h.spawns).toHaveLength(1);
    expect(h.postedCards).toEqual([5]);
  });

  it('continues when the step also searched, when continue_turn is set, or when the reply was empty', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ results: [] }), { status: 200 }));
    try {
      h.model = mockModel([toolStep(['reply', { text: 'checking' }], ['web_search', { query: 'pico' }]), textStep('')]);
      await runFrontTurn(turn({ id: 93 }), io().io);
      expect(calls()).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }

    h.model = mockModel([toolStep(['reply', { text: 'one sec', continue_turn: true }]), textStep('')]);
    const a = io();
    await runFrontTurn(turn({ id: 94 }), a.io);
    expect(calls()).toBe(2);

    h.model = mockModel([toolStep(['reply', { text: '  ' }]), textStep('')]);
    await runFrontTurn(turn({ id: 95, isMention: false }), io(false).io);
    expect(calls()).toBe(2);
  });

  it("the reply result no longer asks for end_turn", async () => {
    h.model = mockModel([toolStep(['reply', { text: 'one sec', continue_turn: true }]), textStep('')]);
    await runFrontTurn(turn({ id: 96 }), io().io);
    const second = JSON.stringify(((h.model as any).doStreamCalls as any[])[1].prompt);
    expect(second).toContain('Replied (');
    expect(second).not.toContain('call end_turn when');
  });
});

describe('runFrontTurn: required tool calls and the plain-text nudge', () => {
  const calls = () => (h.model as any).doStreamCalls as any[];
  const fallbacks = () => h.slack.filter((c) => c.method === 'chat.postMessage' && /couldn't come up with a reply/.test(String(c.args.text)));

  it('asks for a tool call on every step', async () => {
    h.model = mockModel([toolStep(['reply', { text: 'one sec', continue_turn: true }]), toolStep(['end_turn', {}])]);
    await runFrontTurn(turn({ id: 140 }), io().io);
    expect(calls()).toHaveLength(2);
    for (const c of calls()) expect(c.toolChoice).toEqual({ type: 'required' });
  });

  it('a message-shaped text-only step is posted as the reply in code: no nudge, no extra step, no fallback', async () => {
    h.model = mockModel([textStep('The answer is 42.'), toolStep(['reply', { text: 'never' }])]);
    const a = io();
    await runFrontTurn(turn({ id: 141 }), a.io);
    expect(calls()).toHaveLength(1);
    expect(h.slack.filter((c) => c.method === 'chat.postMessage').map((c) => c.args.text)).toEqual(['The answer is 42.']);
    expect(fallbacks()).toHaveLength(0);
    expect(h.events.some((e) => e.type === 'plain_text_nudge')).toBe(false);
    expect(h.events.find((e) => e.type === 'plain_text_reply')?.payload).toMatchObject({ turnId: 141, posted: true });
    expect(a.phases).toEqual(['final']);
  });

  it('an addressed unmentioned turn posts its plain-text answer too; an unaddressed one never does', async () => {
    h.model = mockModel([textStep('Here is what I found: it ships on Friday.')]);
    await runFrontTurn(turn({ id: 147, isMention: false, addressed: true }), io(false).io);
    expect(h.slack.filter((c) => c.method === 'chat.postMessage').map((c) => c.args.text)).toEqual(['Here is what I found: it ships on Friday.']);

    h.slack = [];
    h.model = mockModel([textStep("Looks like they're just chatting, nothing for me here."), textStep('Still just chatting between them.')]);
    await runFrontTurn(turn({ id: 153, isMention: false }), io(false).io);
    expect(calls()).toHaveLength(2); // nudged once, never posted
    expect(h.slack.filter((c) => c.method.startsWith('chat.'))).toHaveLength(0);
  });

  it('text that reads as reasoning gets one more step with the note; a reply then goes out and no fallback', async () => {
    h.model = mockModel([textStep('The user wants the answer, so 42.'), toolStep(['reply', { text: 'The answer is 42.' }])]);
    const a = io();
    await runFrontTurn(turn({ id: 148 }), a.io);
    expect(calls()).toHaveLength(2);
    const second = JSON.stringify(calls()[1].prompt);
    expect(second).toContain('The user wants the answer'); // the discarded text stays in the conversation
    expect(second).toContain('Nobody saw your last text');
    expect(second).toContain("don't mention, apologise for");
    expect(h.slack.filter((c) => c.method === 'chat.postMessage').map((c) => c.args.text)).toEqual(['The answer is 42.']);
    expect(fallbacks()).toHaveLength(0);
    expect(h.events.filter((e) => e.type === 'discarded_text').map((e) => e.payload.text)).toEqual(['The user wants the answer, so 42.']);
    expect(h.events.some((e) => e.type === 'plain_text_nudge')).toBe(true);
    expect(a.phases).toEqual(['final']);
  });

  it('a postable text after the nudge is posted instead of the fallback', async () => {
    h.model = mockModel([textStep('Let me check that.'), textStep('It opens at 9am on weekdays.')]);
    await runFrontTurn(turn({ id: 149 }), io().io);
    expect(calls()).toHaveLength(2);
    expect(h.slack.filter((c) => c.method === 'chat.postMessage').map((c) => c.args.text)).toEqual(['It opens at 9am on weekdays.']);
    expect(fallbacks()).toHaveLength(0);
  });

  it('after a lone reaction, a substantial text is posted; a short one is not', async () => {
    const long = 'Done. The deploy finished and all three services are healthy again, the queue is draining.';
    h.model = mockModel([toolStep(['react', { emoji: 'white_check_mark', continue_turn: true }]), textStep(long)]);
    await runFrontTurn(turn({ id: 150 }), io().io);
    expect(h.slack.filter((c) => c.method === 'chat.postMessage').map((c) => c.args.text)).toEqual([long]);

    h.slack = [];
    h.model = mockModel([toolStep(['react', { emoji: 'white_check_mark', continue_turn: true }]), textStep('All done here.')]);
    await runFrontTurn(turn({ id: 151 }), io().io);
    expect(h.slack.filter((c) => c.method === 'chat.postMessage')).toHaveLength(0);
  });

  it('text written next to end_turn replaces the generic fallback on a mention', async () => {
    const step = [...textStep('It is 42, per the docs.').slice(0, -1), ...toolStep(['end_turn', {}]).slice(1)];
    h.model = mockModel([step]);
    await runFrontTurn(turn({ id: 152 }), io().io);
    expect(fallbacks()).toHaveLength(0);
    expect(h.slack.filter((c) => c.method === 'chat.postMessage').map((c) => c.args.text)).toEqual(['It is 42, per the docs.']);
  });

  it('text next to report_user is a private aside: never posted, the generic fallback goes out', async () => {
    const step = [...textStep('Harassing people again, flagging this quietly.').slice(0, -1), ...toolStep(['report_user', { reason: 'harassment' }], ['end_turn', {}]).slice(1)];
    h.model = mockModel([step]);
    await runFrontTurn(turn({ id: 154 }), io().io);
    expect(h.slack.filter((c) => c.method === 'chat.postMessage').map((c) => c.args.text).join(' ')).not.toContain('flagging');
  });

  it('end_turn with no_reply_requested skips the mention fallback', async () => {
    h.model = mockModel([toolStep(['end_turn', { no_reply_requested: true }])]);
    await runFrontTurn(turn({ id: 155 }), io().io);
    expect(h.slack.filter((c) => c.method === 'chat.postMessage')).toHaveLength(0);
    expect(h.events.some((e) => e.type === 'reply_skipped')).toBe(true);
  });

  it('no_reply_requested does not silence a results turn', async () => {
    h.model = mockModel([toolStep(['end_turn', { no_reply_requested: true }])]);
    await runFrontTurn(turn({ id: 157, kind: 'synthesis' }), io().io);
    expect(h.events.some((e) => e.type === 'reply_skipped')).toBe(false);
  });

  it('plain end_turn on a mention still gets the fallback', async () => {
    h.model = mockModel([toolStep(['end_turn', {}])]);
    await runFrontTurn(turn({ id: 156 }), io().io);
    expect(fallbacks()).toHaveLength(1);
  });

  it('end_turn after the nudge stays silent', async () => {
    h.model = mockModel([textStep('nothing to add here'), toolStep(['end_turn', {}])]);
    await runFrontTurn(turn({ id: 142, isMention: false }), io(false).io);
    expect(calls()).toHaveLength(2);
    expect(h.slack.filter((c) => c.method.startsWith('chat.'))).toHaveLength(0);
  });

  it('plain text again after the nudge ends the turn with the fallback (only one nudge)', async () => {
    h.model = mockModel([textStep('first try'), textStep('second try'), toolStep(['reply', { text: 'never' }])]);
    await runFrontTurn(turn({ id: 143 }), io().io);
    expect(calls()).toHaveLength(2);
    expect(fallbacks()).toHaveLength(1);
    expect(h.events.filter((e) => e.type === 'discarded_text').map((e) => e.payload.text)).toEqual(['first try', 'second try']);
    expect(h.events.filter((e) => e.type === 'plain_text_nudge')).toHaveLength(1);
  });

  it('no nudge for an empty step, after something visible went out, or when stopping', async () => {
    h.model = mockModel([textStep(''), toolStep(['reply', { text: 'never' }])]);
    await runFrontTurn(turn({ id: 144, isMention: false }), io(false).io);
    expect(calls()).toHaveLength(1);

    h.model = mockModel([toolStep(['react', { emoji: 'eyes', continue_turn: true }]), textStep('all done'), toolStep(['reply', { text: 'never' }])]);
    await runFrontTurn(turn({ id: 145 }), io().io);
    expect(calls()).toHaveLength(2);
    expect(h.slack.filter((c) => c.method === 'chat.postMessage')).toHaveLength(0);

    h.slack = [];
    let stop = false;
    h.model = new MockLanguageModelV4({
      doStream: async () => {
        stop = true; // `!stop` arrives while the model writes its text
        return { stream: simulateReadableStream({ chunks: textStep('half an answer') }) as any };
      },
    });
    await runFrontTurn(turn({ id: 146 }), { ...io().io, stopRequested: async () => stop });
    expect(calls()).toHaveLength(1);
    expect(fallbacks()).toHaveLength(0);
    expect(h.events.some((e) => e.type === 'plain_text_nudge')).toBe(false);
  });
});

describe('runFrontTurn: lookup guard', () => {
  const calls = () => (h.model as any).doStreamCalls as any[];
  const toolNames = (i: number) => (calls()[i].tools ?? []).map((t: any) => t.name);
  const promptText = (i: number) => JSON.stringify(calls()[i].prompt);
  const search = (q: string) => toolStep(['web_search', { query: q }]);

  it('a quick answer with one lookup is untouched', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ results: [] }), { status: 200 }));
    try {
      h.model = mockModel([search('a'), toolStep(['reply', { text: 'here you go' }])]);
      await runFrontTurn(turn({ id: 130 }), io().io);
      expect(calls()).toHaveLength(2);
      for (let i = 0; i < 2; i++) {
        expect(toolNames(i)).toContain('web_search');
        expect(promptText(i)).not.toContain('system_note');
      }
      expect(h.events.some((e) => e.type === 'lookup_guard')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('nudges towards spawn_subagent after 2 lookup steps, then switches research tools off after 2 more', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ results: [] }), { status: 200 }));
    try {
      h.model = mockModel([
        search('1'),
        toolStep(['reply', { text: 'looking', continue_turn: true }], ['web_search', { query: '2' }]),
        search('3'),
        search('4'),
        toolStep(['reply', { text: 'handing this to subagents' }], ['spawn_subagent', { tasks: [{ title: 'Dig', instructions: 'dig in' }] }]),
      ]);
      await runFrontTurn(turn({ id: 131 }), io().io);
      expect(calls()).toHaveLength(5);
      // Steps 0-1: no note, research available.
      for (let i = 0; i < 2; i++) expect(promptText(i)).not.toContain('system_note');
      // Step 2 (after 2 lookup steps): the nudge, tools unchanged.
      expect(promptText(2)).toContain("You've done 2 rounds of lookups");
      expect(promptText(2)).toContain('spawn_subagent');
      expect(toolNames(2)).toContain('web_search');
      // Step 4 (after 4): research off, reply and spawn_subagent still there; the nudge is not repeated.
      expect(promptText(4)).toContain('Research tools are now off');
      expect(promptText(4).split("You've done").length - 1).toBe(1);
      expect(toolNames(4)).not.toContain('web_search');
      expect(toolNames(4)).toEqual(expect.arrayContaining(['reply', 'spawn_subagent', 'end_turn']));
      expect(h.spawns).toHaveLength(1);
      expect(h.events.filter((e) => e.type === 'lookup_guard').map((e) => e.payload.guard)).toEqual(['nudge', 'restrict']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a final reply sharing its step with a lookup keeps the turn going, with a note to use the results', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ results: [] }), { status: 200 }));
    try {
      h.model = mockModel([toolStep(['reply', { text: 'probably 42' }], ['web_search', { query: 'x' }]), toolStep(['end_turn', {}])]);
      await runFrontTurn(turn({ id: 132 }), io().io);
      expect(calls()).toHaveLength(2);
      expect(promptText(1)).toContain('Your reply went out in the same step as lookups');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('runFrontTurn: conversation state', () => {
  it('frames an addressed (non-mention) turn as talking with the bot', async () => {
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 97, isMention: false, addressed: true }), io(false).io);
    expect(turnText()).toContain('<@U1> is talking with you in this thread (no @mention needed): respond');
    expect(turnText()).not.toContain('unmentioned follow-up');
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 98, isMention: false }), io(false).io);
    expect(turnText()).toContain('This is an unmentioned follow-up');
  });

  it('frames a turn that passed the relevance gate as meant for the bot, not as an optional follow-up', async () => {
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 103, isMention: false, gated: true }), io(false).io);
    expect(turnText()).toContain('a relevance check judged that <new_messages> from <@U1> is meant for you');
    expect(turnText()).toContain('unless it is clearly not for you');
    expect(turnText()).not.toContain('respond only if it is addressed to you');
    // Addressed wins (an answer to the bot / a partner follow-up that also passed the gate).
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 104, isMention: false, gated: true, addressed: true }), io(false).io);
    expect(turnText()).toContain('is talking with you in this thread');
    // A partner follow-up that passed the gate may still be just "ok" or musing; a direct answer to the bot's question isn't.
    expect(turnText()).toContain("unless they're clearly just acknowledging or thinking aloud");
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 105, isMention: false, addressed: true }), io(false).io);
    expect(turnText()).not.toContain('acknowledging or thinking aloud');
  });

  it('every delivered reply updates the thread (idle clock, partner, awaited answer)', async () => {
    const queries: string[] = [];
    h.sqlHook = (q) => void queries.push(q) as any;
    h.model = mockModel([toolStep(['reply', { text: 'want me to dig deeper?' }])]);
    await runFrontTurn(turn({ id: 99 }), io().io);
    expect(queries.some((q) => q.includes('last_bot_reply_at = now()') && q.includes('awaits_reply_from'))).toBe(true);
  });

  it("a user turn's replies retire earlier replies' unpressed buttons (once per turn); a results turn's don't", async () => {
    h.model = mockModel([toolStep(['reply', { text: 'first' }], ['reply', { text: 'second' }])]);
    await runFrontTurn(turn({ id: 98 }), io().io);
    expect(h.retired).toEqual([['C1:100.000001', 98]]);
    h.retired = [];
    h.model = mockModel([toolStep(['reply', { text: 'results' }])]);
    await runFrontTurn(turn({ id: 97, kind: 'synthesis' }), io().io);
    expect(h.retired).toEqual([]);
  });

  it('records the turn\'s tool calls and shows a recent previous turn\'s calls to the next user turn', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ results: [] }), { status: 200 }));
    try {
      h.model = mockModel([toolStep(['web_search', { query: 'nd studio' }]), toolStep(['reply', { text: 'found it' }])]);
      await runFrontTurn(turn({ id: 100 }), io().io);
    } finally {
      vi.unstubAllGlobals();
    }
    const ev = h.events.find((e) => e.type === 'turn_tools')!;
    // Each reported call carries the id it was stored under (get_tool_result, tool-calls.ts).
    expect(ev.payload).toEqual({ turnId: 100, calls: [{ tool: 'web_search', args: '{"query":"nd studio"}', id: expect.stringMatching(/^tc_[a-z0-9]{10}$/) }] });
    const callId = (ev.payload as any).calls[0].id as string;

    h.sqlHook = (q) => {
      if (q.includes('from turns where thread_id') && q.includes("status in ('done', 'error')")) return [{ id: 100, finishedAt: new Date() }];
      if (q.includes("type = 'turn_tools'")) return [{ payload: ev.payload }];
      return undefined;
    };
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 101 }), io().io);
    expect(turnText()).toContain('<previous_turn_tools');
    expect(turnText()).toContain(`- web_search [${callId}] {"query":"nd studio"}`);
    expect(turnText()).toContain('get_tool_result(id)');
    // An older event without ids still renders.
    h.sqlHook = (q) => {
      if (q.includes('from turns where thread_id') && q.includes("status in ('done', 'error')")) return [{ id: 100, finishedAt: new Date() }];
      if (q.includes("type = 'turn_tools'")) return [{ payload: { turnId: 100, calls: [{ tool: 'web_search', args: '{"query":"old"}' }] } }];
      return undefined;
    };
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 101 }), io().io);
    expect(turnText()).toContain('- web_search {"query":"old"}');

    // Too old, or not a user turn: nothing.
    h.sqlHook = (q) => (q.includes('from turns where thread_id') && q.includes("status in ('done', 'error')") ? [{ id: 100, finishedAt: new Date(Date.now() - 3600_000) }] : undefined);
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 102 }), io().io);
    expect(turnText()).not.toContain('<previous_turn_tools');
  });
});

describe('runFrontTurn: bare ping', () => {
  const pingRows = (q: string) => (q.includes('from messages where channel_id') && q.includes('and ts in') ? [{ text: '<@UBOT>', files: [] }] : undefined);

  it("acts on the speaker's own unanswered earlier request instead of asking what they need", async () => {
    h.sqlHook = (q) => {
      if (q.includes('order by ts::numeric desc limit 1') && q.includes('bot_id is null')) return [{ ts: '100.000001', text: 'can you check the pico w price', files: [] }];
      if (q.includes('as answered')) return [{ answered: false }];
      return pingRows(q);
    };
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 110 }), io().io);
    expect(turnText()).toContain('Their earlier message [100.000001] in <thread_history> got no answer from you');
    expect(turnText()).not.toContain('casually asking');
  });

  it('a pointer ping ("^") also acts on the unanswered earlier request; a pointer message is not itself a request', async () => {
    h.sqlHook = (q) => {
      if (q.includes('order by ts::numeric desc limit 1') && q.includes('bot_id is null')) return [{ ts: '100.000001', text: 'make me a landing page for the club', files: [] }];
      if (q.includes('as answered')) return [{ answered: false }];
      if (q.includes('from messages where channel_id') && q.includes('and ts in')) return [{ text: '<@UBOT> ^', files: [] }];
      return undefined;
    };
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 112 }), io().io);
    expect(turnText()).toContain('Their earlier message [100.000001] in <thread_history> got no answer from you');

    h.sqlHook = (q) => {
      if (q.includes('order by ts::numeric desc limit 1') && q.includes('bot_id is null')) return [{ ts: '100.000001', text: '<@UBOT> ^^', files: [] }];
      if (q.includes('as answered')) return [{ answered: false }];
      if (q.includes('from messages where channel_id') && q.includes('and ts in')) return [{ text: '<@UBOT> this', files: [] }];
      return undefined;
    };
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 113 }), io().io);
    expect(turnText()).not.toContain('got no answer from you');
    expect(turnText()).toContain('which message they mean');
  });

  it('asks what they need when the earlier request was answered (or there is none)', async () => {
    h.sqlHook = (q) => {
      if (q.includes('order by ts::numeric desc limit 1') && q.includes('bot_id is null')) return [{ ts: '100.000001', text: 'can you check the pico w price', files: [] }];
      if (q.includes('as answered')) return [{ answered: true }];
      return pingRows(q);
    };
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 111 }), io().io);
    expect(turnText()).toContain('otherwise reply briefly and casually asking what they need');
    expect(turnText()).not.toContain('got no answer from you');
  });
});

describe('barePingKind', () => {
  it('only mentions (and punctuation / politeness): a plain bare ping', () => {
    for (const t of ['<@UBOT>', '<@UBOT|bot> ?', '<@UBOT> pls', '<@UBOT> please!', '<@UBOT> <@U2>', '']) expect(barePingKind(t), t).toBe('plain');
  });

  it('mentions plus a pointer at an earlier message: a pointer ping', () => {
    for (const t of [
      '<@UBOT> ^',
      '<@UBOT> ^^',
      '^^^ <@UBOT>',
      '<@UBOT> ↑',
      '<@UBOT> ⬆️',
      '<@UBOT> ⬆',
      '<@UBOT> :point_up:',
      '<@UBOT> :point_up_2:',
      '<@UBOT> :point_up::skin-tone-3:',
      '<@UBOT> :arrow_up:',
      '<@UBOT> this',
      '<@UBOT> THIS?',
      '<@UBOT> that pls',
      '<@UBOT> above',
      '<@UBOT> see above',
      '<@UBOT> this ^',
      '<@UBOT> this^',
      '<@UBOT> please ^?',
      '<@UBOT>^',
    ])
      expect(barePingKind(t), t).toBe('pointer');
  });

  it('anything else is a request of its own', () => {
    for (const t of [
      '<@UBOT> hi',
      '<@UBOT> do this',
      '<@UBOT> is this true',
      '<@UBOT> see',
      '<@UBOT> above the fold?',
      '<@UBOT> ^ but in python',
      '<@UBOT> :eyes:',
      '<@UBOT> :point_up: also check the docs',
      '<@UBOT> yes',
    ])
      expect(barePingKind(t), t).toBeNull();
  });
});

describe('barePingInstruction', () => {
  it('points at the unanswered request for both kinds; a pointer without one may mean the channel message the thread starts under', () => {
    expect(barePingInstruction({ ts: '1.5' }, 'pointer')).toContain('Their earlier message [1.5] in <thread_history> got no answer from you');
    expect(barePingInstruction({ ts: '1.5' }, 'pointer')).toContain('pointing at an earlier message');
    expect(barePingInstruction({ ts: '1.5' })).toContain('with no new request in the message');
    expect(barePingInstruction(null, 'pointer')).toContain('which message they mean');
    expect(barePingInstruction(null, 'pointer')).not.toContain('Do not answer messages from <channel_background>');
    expect(barePingInstruction(null)).toContain('Do not answer messages from <channel_background>');
  });
});

describe('runFrontTurn: queued user turns in non-user turns', () => {
  it('a synthesis turn is told to leave messages queued as their own turns alone', async () => {
    h.sqlHook = (q) => {
      if (q.includes('from runs r join subagents')) return [{ id: 1, subagentId: 'sa_1', title: 'T', ownerId: 'U1', status: 'complete', instructions: 'x', result: 'r', error: null, isResume: false }];
      if (q.includes("kind = 'user' and status = 'pending'")) return [{ authorId: 'UADMIN', messageTs: ['100.000009', '100.000008'] }];
      return undefined;
    };
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 120, kind: 'synthesis', cardId: 5, messageTs: [], isMention: false }), io(false).io);
    expect(turnText()).toContain('Queued after this turn');
    expect(turnText()).toContain('<@UADMIN>: [100.000008] [100.000009]');
    // Groundwork for a deliverable: produce it now, not a report plus an offer.
    expect(turnText()).toContain('groundwork for something the speaker asked you to produce');

    // User turns don't get it.
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 121 }), io().io);
    expect(turnText()).not.toContain('Queued after this turn');
  });

  it('a results turn is told to leave newer messages still in debounce or at the gate to their own turn', async () => {
    h.sqlHook = (q) => {
      if (q.includes('from runs r join subagents')) return [{ id: 1, subagentId: 'sa_1', title: 'T', ownerId: 'U1', status: 'complete', instructions: 'x', result: 'r', error: null, isResume: false }];
      if (q.includes('not exists (select 1 from turns u')) return [{ userId: 'U1', ts: '100.000012' }, { userId: 'U1', ts: '100.000011' }, { userId: 'U2', ts: '100.000010' }];
      return undefined;
    };
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 122, kind: 'synthesis', cardId: 5, messageTs: [], isMention: false }), io(false).io);
    const t = turnText();
    expect(t).toContain('Still being handled: these newer messages');
    expect(t).toContain('<@U1>: [100.000011] [100.000012]\n<@U2>: [100.000010]');
    expect(t).not.toContain('Queued after this turn');

    // A scheduled turn (reminder) too.
    h.sqlHook = (q) => (q.includes('not exists (select 1 from turns u') ? [{ userId: 'U2', ts: '100.000010' }] : undefined);
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 123, kind: 'scheduled', messageTs: [], isMention: false }), io(false).io);
    expect(turnText()).toContain('Still being handled');
  });
});

describe('runFrontTurn: spawn_subagent fan-out', () => {
  it('one call with several tasks starts one subagent per task on the same card; a failed one is reported, not fatal', async () => {
    const tasks = [
      { title: 'Pico 2 W', instructions: 'Research the Pico 2 W' },
      { title: 'FAIL', instructions: 'x' },
      { title: 'ESP32-C6', instructions: 'Research the ESP32-C6' },
    ];
    h.model = mockModel([toolStep(['reply', { text: 'on it', continue_turn: true }]), toolStep(['spawn_subagent', { tasks }]), toolStep(['end_turn', {}])]);
    await runFrontTurn(turn({ id: 80 }), io().io);
    expect(h.spawns.map((o) => o.title)).toEqual(['Pico 2 W', 'FAIL', 'ESP32-C6']);
    expect(h.spawns.every((o) => o.turnId === 80 && o.ownerId === 'U1')).toBe(true);
    expect(h.postedCards).toEqual([5]);
    const toolResult = JSON.stringify(((h.model as any).doStreamCalls as any[])[2].prompt);
    expect(toolResult).toContain('sa_1');
    expect(toolResult).toContain('sa_3');
    expect(toolResult).toContain('not_started');
  });
});

describe('runFrontTurn: native stop', () => {
  const slackError = (code: string) => Object.assign(new Error(code), { data: { ok: false, error: code } });

  it('ends at the next step boundary after stop, with no fallback', async () => {
    h.activeRuns = 1; // post mode
    const steps = () => [toolStep(['reply', { text: 'first' }], ['search_emojis', { query: 'y' }]), toolStep(['search_emojis', { query: 'x' }]), textStep('')];
    h.model = mockModel(steps());
    const { io: tio } = io();
    let stop = false;
    // Baseline: without a stop, all three steps run.
    await runFrontTurn(turn({ id: 21 }), { ...tio, stopRequested: async () => stop });
    expect(((h.model as any).doStreamCalls as any[]).length).toBe(3);

    h.slack = [];
    h.events = [];
    h.model = mockModel(steps());
    stop = false;
    h.slackHook = (method) => {
      if (method === 'chat.postMessage') stop = true; // user presses stop right after the first reply lands
    };
    await runFrontTurn(turn({ id: 22 }), { ...io().io, stopRequested: async () => stop });
    expect(((h.model as any).doStreamCalls as any[]).length).toBe(1);
    expect(h.slack.filter((c) => c.method === 'chat.postMessage').map((c) => c.args.text)).toEqual(['first']);
    expect(h.events.some((e) => e.type === 'turn_stopped')).toBe(true);
  });

  it('a stop mid-step aborts the model call: the side-effecting tool it was writing never runs', async () => {
    // A long tool call (like create_canvas with a big body) is still streaming when the user stops.
    const json = JSON.stringify({ emoji: 'thumbsup', note: 'x'.repeat(200) });
    const deltas = [];
    for (let i = 0; i < json.length; i += 5) deltas.push({ type: 'tool-input-delta', id: 'r1', delta: json.slice(i, i + 5) });
    const slowReact = [
      { type: 'stream-start', warnings: [] },
      { type: 'tool-input-start', id: 'r1', toolName: 'react' },
      ...deltas,
      { type: 'tool-input-end', id: 'r1' },
      { type: 'tool-call', toolCallId: 'r1', toolName: 'react', input: json },
      { type: 'finish', usage, finishReason: { unified: 'tool-calls', raw: 'tool_calls' } },
    ];
    h.model = mockModel([slowReact, textStep('')], 30); // ~1.3 s of streaming
    let stop = false;
    const timer = setTimeout(() => (stop = true), 150);
    const started = Date.now();
    try {
      await expect(runFrontTurn(turn({ id: 27 }), { ...io().io, stopRequested: async () => stop })).resolves.toBeUndefined();
    } finally {
      clearTimeout(timer);
    }
    expect(Date.now() - started).toBeLessThan(1200);
    expect(h.slack.map((c) => c.method)).not.toContain('reactions.add');
    expect(h.slack.filter((c) => c.method === 'chat.postMessage')).toHaveLength(0);
    expect(h.events.some((e) => e.type === 'turn_stopped')).toBe(true);
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
  });

  it('does not call the model when stop was already requested, and posts no fallback', async () => {
    h.model = mockModel([replyStep('hello')]);
    await runFrontTurn(turn({ id: 23 }), { ...io().io, stopRequested: async () => true });
    expect(((h.model as any).doStreamCalls as any[]).length).toBe(0);
    expect(h.slack.filter((c) => c.method.startsWith('chat.'))).toHaveLength(0);
  });

  it('a stream Slack halted is not re-posted, and the reply tool reports the stop', async () => {
    const text = 'This is a long streamed answer that the user will stop halfway through, sorry.';
    h.model = mockModel([replyStep(text, 4), textStep('')], 30);
    let stop = false;
    let appends = 0;
    h.slackHook = (method) => {
      // The first append carries the first text into the (early-opened) stream: halted once something is visible.
      if (method === 'chat.appendStream' && ++appends > 1) {
        stop = true;
        throw slackError('message_not_in_streaming_state');
      }
      if (method === 'chat.stopStream' && stop) throw slackError('message_not_in_streaming_state');
    };
    await expect(runFrontTurn(turn({ id: 24 }), { ...io().io, stopRequested: async () => stop })).resolves.toBeUndefined();
    const chat = h.slack.map((c) => c.method).filter((m) => m.startsWith('chat.'));
    expect(chat[0]).toBe('chat.startStream');
    expect(chat).not.toContain('chat.postMessage');
    expect(h.events.find((e) => e.type === 'reply')?.payload).toMatchObject({ stopped: true });
    expect(((h.model as any).doStreamCalls as any[]).length).toBe(1);
  });

  it('stops appending to the stream as soon as stop is requested', async () => {
    const text = 'A long streamed answer that keeps going and going while the user loses interest and presses stop.';
    h.model = mockModel([replyStep(text, 3), textStep('')], 25);
    let stop = false;
    let appends = 0;
    h.slackHook = (method) => {
      if (method === 'chat.appendStream' && ++appends === 2) stop = true;
    };
    await runFrontTurn(turn({ id: 26 }), { ...io().io, stopRequested: async () => stop });
    const chat = h.slack.map((c) => c.method).filter((m) => m.startsWith('chat.'));
    expect(chat.filter((m) => m === 'chat.appendStream')).toHaveLength(2);
    expect(chat.at(-1)).toBe('chat.stopStream');
    expect(chat).not.toContain('chat.postMessage');
  });

  it('a halted stream is not re-posted even before the stop flag is visible', async () => {
    const text = 'Another long streamed answer, halted by Slack before our worker saw the stop event.';
    h.model = mockModel([replyStep(text, 4), textStep('')], 30);
    h.slackHook = (method) => {
      if (method === 'chat.appendStream' || method === 'chat.stopStream') throw slackError('message_not_in_streaming_state');
    };
    await runFrontTurn(turn({ id: 25 }), { ...io().io, stopRequested: async () => false });
    expect(h.slack.map((c) => c.method)).not.toContain('chat.postMessage');
  });
});

describe('runFrontTurn: model freedom', () => {
  const toolNames = (i: number) => (((h.model as any).doStreamCalls as any[])[i].tools ?? []).map((t: any) => t.name);
  const methods = () => h.slack.map((c) => c.method);

  it('lets the model both react and reply, and ends when it stops calling tools', async () => {
    h.activeRuns = 1;
    h.model = mockModel([toolStep(['react', { emoji: 'tada', continue_turn: true }]), toolStep(['reply', { text: 'congrats on shipping it!', continue_turn: true }]), textStep('')]);
    await runFrontTurn(turn({ id: 70 }), io().io);
    expect(methods()).toContain('reactions.add');
    expect(methods()).toContain('chat.postMessage');
    expect(methods()).not.toContain('reactions.remove');
    expect(((h.model as any).doStreamCalls as any[]).length).toBe(3);
  });

  it('a reaction-only turn with end_turn completes with no chat post', async () => {
    h.model = mockModel([toolStep(['react', { emoji: 'heart' }], ['end_turn', {}])]);
    await expect(runFrontTurn(turn({ id: 72 }), io(true).io)).resolves.toBeUndefined();
    expect(methods()).toEqual(['reactions.add']);
    expect(h.events.some((e) => e.type === 'reply')).toBe(false);
  });

  it('posts a second reply if the model sends one', async () => {
    h.activeRuns = 1;
    h.model = mockModel([toolStep(['reply', { text: 'one sec', continue_turn: true }]), toolStep(['reply', { text: 'one sec' }]), textStep('')]);
    await runFrontTurn(turn({ id: 71 }), io().io);
    expect(h.slack.filter((c) => c.method === 'chat.postMessage').length).toBe(2);
  });

  it('offers no title tools: a write-up\'s card title is a background job after the reply (no model step)', async () => {
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 45, isMention: false }), io(false).io);
    expect(toolNames(0)).toContain('reply');
    expect(toolNames(0)).not.toContain('set_card_title');
    expect(toolNames(0)).not.toContain('set_session_title');
    expect(h.titleJobs).toEqual([]);

    h.sqlHook = (q) => (q.includes('from runs r join subagents') ? [{ id: 1, subagentId: 'sa_1', title: 'T', ownerId: 'U1', status: 'complete', instructions: 'x', result: 'r', error: null, isResume: false }] : undefined);
    h.model = mockModel([replyStep('Here is what they found.'), textStep('')]);
    await runFrontTurn(turn({ id: 46, kind: 'synthesis', cardId: 5, messageTs: [] }), io(false).io);
    expect(toolNames(0)).not.toContain('set_card_title');
    expect(JSON.stringify(h.model.doStreamCalls[0].prompt)).not.toContain('set_card_title');
    expect(h.titleJobs).toEqual([['card', 5, 46]]);
  });

  it('DM threads: <session> has no title instructions; a delivered reply enqueues the session-title job', async () => {
    h.model = mockModel([replyStep('hi')]);
    await runFrontTurn(turn({ id: 47, isMention: false }), io(false).io);
    expect(JSON.stringify(h.model.doStreamCalls[0].prompt.at(-1))).not.toContain('<session>');
    expect(h.titleJobs).toEqual([]); // not a DM

    h.sqlHook = (q) => (q.includes('left join agent_sessions') ? [{ isDm: true, title: 'Pico question', titleBy: 'user' }] : undefined);
    h.model = mockModel([replyStep('Sure, here it is.')]);
    await runFrontTurn(turn({ id: 48 }), io().io);
    expect(toolNames(0)).not.toContain('set_session_title');
    const prompt = JSON.stringify(h.model.doStreamCalls[0].prompt.at(-1));
    expect(prompt).toContain('<session>');
    expect(prompt).not.toContain('set_session_title');
    expect(h.titleJobs).toEqual([['session', 'C1:100.000001', 48]]);

    // Nothing delivered: no job.
    h.titleJobs = [];
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 49, isMention: false }), io(false).io);
    expect(h.titleJobs).toEqual([]);
  });

});

describe('runFrontTurn: status activity', () => {
  function ioWithActivity(isMention: boolean) {
    const activity: string[] = [];
    return { activity, io: { ...io(isMention).io, setActivity: (t: string) => void activity.push(t) } };
  }

  it('reports work tools once each (from input start), never reply/react/search_emojis', async () => {
    const input = JSON.stringify({ tasks: [{ title: 'Research', instructions: 'Research it' }] });
    const spawnStreamed = [
      { type: 'stream-start', warnings: [] },
      { type: 'tool-input-start', id: 's1', toolName: 'spawn_subagent' },
      { type: 'tool-input-delta', id: 's1', delta: input },
      { type: 'tool-input-end', id: 's1' },
      { type: 'tool-call', toolCallId: 's1', toolName: 'spawn_subagent', input },
      { type: 'finish', usage, finishReason: { unified: 'tool-calls', raw: 'tool_calls' } },
    ];
    h.model = mockModel([toolStep(['search_emojis', { query: 'x' }]), spawnStreamed, replyStep('On it.'), textStep('')]);
    const { io: tio, activity } = ioWithActivity(false);
    await runFrontTurn(turn({ id: 60, isMention: false }), tio);
    expect(activity).toEqual(['Digging in…']);
  });

  it('web_search is a client tool: announced as "Searching the web…", Exa results go back to the model', async () => {
    const exa: any[] = [];
    vi.stubGlobal('fetch', async (url: any, init: any) => {
      exa.push({ url: String(url), body: JSON.parse(init.body) });
      return Response.json({ results: [{ title: 'Pico 2 W', url: 'https://example.com/pico', highlights: ['Costs $7.'] }], costDollars: { total: 0.004 } });
    });
    try {
      h.model = mockModel([toolStep(['web_search', { query: 'pico 2 w price' }]), replyStep('About $7.'), textStep('')]);
      const { io: tio, activity } = ioWithActivity(true);
      await runFrontTurn(turn({ id: 64 }), tio);
      expect(activity).toEqual(['Searching the web…']);
      expect(exa).toEqual([{ url: 'https://api.exa.ai/search', body: expect.objectContaining({ query: 'pico 2 w price', type: 'instant' }) }]);
      const second = JSON.stringify(h.model.doStreamCalls[1].prompt);
      expect(second).toContain('https://example.com/pico');
      expect(second).toContain('Costs $7.');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a turn that only replies or reacts reports no activity', async () => {
    h.model = mockModel([replyStep('Sure thing.'), textStep('')]);
    const a = ioWithActivity(false);
    await runFrontTurn(turn({ id: 61, isMention: false }), a.io);
    h.model = mockModel([toolStep(['react', { emoji: 'thumbsup' }]), textStep('')]);
    const b = ioWithActivity(false);
    await runFrontTurn(turn({ id: 62, isMention: false }), b.io);
    h.model = mockModel([textStep('nothing to add')]);
    const c = ioWithActivity(false);
    await runFrontTurn(turn({ id: 63, isMention: false }), c.io);
    expect([a.activity, b.activity, c.activity]).toEqual([[], [], []]);
  });

  describe('activity cards (STATUS_ACTIVITY_MODE=tasks)', () => {
    const exaOk = async () => Response.json({ results: [{ title: 'Pico', url: 'https://example.com/pico', highlights: ['Costs $7.'] }] });
    const cards = (m: { args: any }) => (m.args.chunks ?? []).filter((c: any) => c.type === 'task_update').map((c: any) => `${c.title}:${c.status}`);

    it('the lookup shows as a task card in the message the reply then streams into; the final message drops it', async () => {
      vi.stubGlobal('fetch', exaOk);
      const released: number[] = [];
      try {
        h.model = mockModel([toolStep(['web_search', { query: 'pico price' }]), replyStep('About $7 at most shops.'), textStep('')]);
        const a = ioWithActivity(true);
        await runFrontTurn(turn({ id: 65 }), { ...a.io, sessionReleased: () => void released.push(1) });
        const chat = h.slack.filter((c) => c.method.startsWith('chat.'));
        expect([...new Set(chat.map((c) => c.method))]).toEqual(['chat.startStream', 'chat.appendStream', 'chat.stopStream', 'chat.update']);
        expect(chat.filter((c) => c.method === 'chat.startStream')).toHaveLength(1); // one message for card + reply
        expect(cards(chat[0]!)).toEqual(['Searching the web…:in_progress']);
        expect(cards(chat[1]!)).toEqual(['Searching the web…:complete']);
        expect(chat[1]!.args.chunks.at(-1)).toMatchObject({ type: 'markdown_text' });
        expect(chat.at(-1)!.args.blocks).toEqual([{ type: 'markdown', text: 'About $7 at most shops.' }, expect.objectContaining({ type: 'context', block_id: 'reply_footer' })]); // the response time last
        expect(released).toEqual([1]); // the reply's stopStream set the session active
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('a turn that looks something up and then stays silent leaves nothing behind', async () => {
      vi.stubGlobal('fetch', exaOk);
      try {
        h.model = mockModel([toolStep(['web_search', { query: 'pico price' }]), textStep('')]);
        await runFrontTurn(turn({ id: 66 }), ioWithActivity(true).io);
        // the activity message is gone before the mention fallback is posted
        expect(h.slack.filter((c) => c.method.startsWith('chat.')).map((c) => c.method)).toEqual(['chat.startStream', 'chat.stopStream', 'chat.delete', 'chat.postMessage']);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('unmentioned follow-ups get no cards (no post + delete in the thread), only the lifecycle status', async () => {
      vi.stubGlobal('fetch', exaOk);
      try {
        h.model = mockModel([toolStep(['web_search', { query: 'pico price' }]), textStep('')]);
        const a = ioWithActivity(false);
        await runFrontTurn(turn({ id: 68, isMention: false }), a.io);
        expect(a.activity).toEqual(['Searching the web…']);
        expect(h.slack.filter((c) => c.method.startsWith('chat.'))).toEqual([]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('no new activity message once the turn has replied (the status still shows the work)', async () => {
      vi.stubGlobal('fetch', exaOk);
      try {
        h.model = mockModel([replyStep('Let me check.', 7, { continue_turn: true }), toolStep(['web_search', { query: 'pico price' }]), textStep('')]);
        const a = ioWithActivity(true);
        await runFrontTurn(turn({ id: 69 }), a.io);
        expect(a.activity).toEqual(['Searching the web…']);
        const chat = h.slack.filter((c) => c.method.startsWith('chat.'));
        expect(chat.filter((c) => c.method === 'chat.startStream')).toHaveLength(1); // the reply only
        expect(chat.flatMap(cards)).toEqual([]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    /** spawn_subagent and a reply streamed in one step (the turn ends with it, no end_turn step). */
    function spawnAndReplyStep(reply: string) {
      const input = JSON.stringify({ tasks: [{ title: 'Research', instructions: 'Research it' }] });
      const json = JSON.stringify({ text: reply });
      return [
        { type: 'stream-start', warnings: [] },
        { type: 'tool-input-start', id: 's1', toolName: 'spawn_subagent' },
        { type: 'tool-input-delta', id: 's1', delta: input },
        { type: 'tool-input-end', id: 's1' },
        { type: 'tool-call', toolCallId: 's1', toolName: 'spawn_subagent', input },
        { type: 'tool-input-start', id: 'c1', toolName: 'reply' },
        ...[0, 8, 16, 24, 32].map((i) => ({ type: 'tool-input-delta', id: 'c1', delta: json.slice(i, i + 8) })),
        { type: 'tool-input-delta', id: 'c1', delta: json.slice(40) },
        { type: 'tool-input-end', id: 'c1' },
        { type: 'tool-call', toolCallId: 'c1', toolName: 'reply', input: json },
        { type: 'finish', usage, finishReason: { unified: 'tool-calls', raw: 'tool_calls' } },
      ];
    }
    /** Each task card's last status in a message, folded over every call on it up to and including its stopStream. */
    function statusesAtStop(ts: string) {
      const status: Record<string, string> = {};
      for (const c of h.slack) {
        if (!['chat.startStream', 'chat.appendStream', 'chat.stopStream'].includes(c.method)) continue;
        if (c.method !== 'chat.startStream' && c.args.ts !== ts) continue;
        for (const k of c.args.chunks ?? []) if (k.type === 'task_update') status[k.title] = k.status;
        if (c.method === 'chat.stopStream') break;
      }
      return status;
    }

    it('reply + spawn in one step, posted whole (subagents running): the live plan becomes the reply message with its card', async () => {
      h.activeRuns = 1;
      h.cardBlock = () => ({ type: 'plan', block_id: 'card_5_plan', title: 'Task 1', tasks: [] });
      h.model = mockModel([spawnAndReplyStep('On it, I started a subagent.'), textStep('never reached')], 2);
      await runFrontTurn(turn({ id: 71 }), ioWithActivity(true).io);
      expect(h.model.doStreamCalls).toHaveLength(1); // the step ended the turn
      const chat = h.slack.filter((c) => c.method.startsWith('chat.'));
      expect(chat.map((c) => c.method)).toEqual(['chat.startStream', 'chat.stopStream', 'chat.update']);
      expect(chat[0]!.args.task_display_mode).toBe('plan');
      expect(cards(chat[0]!)).toEqual(['Digging in…:in_progress']);
      // the stop finishes the task (Slack shows a task still in progress at the stop as failed), no error status
      expect(cards(chat[1]!)).toEqual(['Digging in…:complete']);
      expect(chat.flatMap(cards).some((c) => c.endsWith(':error'))).toBe(false);
      // the message is rewritten as [card, reply]; the card lives there
      expect(chat[2]!.args.ts).toBe(chat[1]!.args.ts);
      expect(chat[2]!.args.blocks.map((b: any) => b.type)).toEqual(['plan', 'markdown', 'context']);
      expect(h.cardAttached).toEqual([chat[1]!.args.ts]);
      expect(h.postedCards).toEqual([5]); // re-rendered with the final state at the end of the turn
    });

    it('reply + spawn in one step, streamed: the reply adopts the card, finished before the stop', async () => {
      h.model = mockModel([spawnAndReplyStep('On it, I started a subagent.'), textStep('never reached')], 2);
      await runFrontTurn(turn({ id: 72 }), ioWithActivity(true).io);
      const chat = h.slack.filter((c) => c.method.startsWith('chat.'));
      expect(chat.filter((c) => c.method === 'chat.startStream')).toHaveLength(1);
      const ts = chat.find((c) => c.method === 'chat.stopStream')!.args.ts;
      expect(statusesAtStop(ts)).toEqual({ 'Digging in…': 'complete' });
      expect(chat.flatMap(cards).some((c) => c.endsWith(':error'))).toBe(false);
      expect(chat.at(-1)).toMatchObject({ method: 'chat.update', args: { blocks: [{ type: 'markdown', text: 'On it, I started a subagent.' }, expect.objectContaining({ type: 'context', block_id: 'reply_footer' })] } });
    });

    it('a lookup is a step on the turn card: saved, rendered above the streamed reply, attached', async () => {
      vi.stubGlobal('fetch', exaOk);
      try {
        h.cardBlock = () => (h.cardSteps.length ? { type: 'plan', block_id: 'card_5_plan', title: 'Searched the web', tasks: [{ type: 'task_card', task_id: 'step_1', title: 'Searched the web', status: 'complete' }] } : null);
        h.model = mockModel([toolStep(['web_search', { query: 'pico price' }]), replyStep('About $7 at most shops.'), textStep('')]);
        await runFrontTurn(turn({ id: 74 }), ioWithActivity(true).io);
        expect(h.cardSteps).toEqual([{ tool: 'web_search', status: 'complete' }]);
        const update = h.slack.filter((c) => c.method === 'chat.update').at(-1)!;
        expect(update.args.blocks.map((b: any) => b.type)).toEqual(['plan', 'markdown', 'context']);
        expect(h.cardAttached).toEqual([update.args.ts]);
        expect(h.postedCards).toEqual([5]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('a turn without lookups or subagents gets no card', async () => {
      h.model = mockModel([replyStep('Sure thing.'), textStep('')]);
      await runFrontTurn(turn({ id: 75 }), ioWithActivity(true).io);
      expect(h.cardSteps).toEqual([]);
      expect(h.postedCards).toEqual([]);
      expect(h.cardAttached).toEqual([]);
    });

    it('unmentioned follow-ups record no steps (card-free)', async () => {
      vi.stubGlobal('fetch', exaOk);
      try {
        h.model = mockModel([toolStep(['web_search', { query: 'pico price' }]), replyStep('About $7.'), textStep('')]);
        await runFrontTurn(turn({ id: 76, isMention: false }), ioWithActivity(false).io);
        expect(h.cardSteps).toEqual([]);
        expect(h.postedCards).toEqual([]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('no activity cards when the pipeline shows no status (no setActivity)', async () => {
      vi.stubGlobal('fetch', exaOk);
      try {
        h.model = mockModel([toolStep(['web_search', { query: 'pico price' }]), textStep('')]);
        await runFrontTurn(turn({ id: 67, isMention: false }), io(false).io);
        expect(h.slack.filter((c) => c.method.startsWith('chat.'))).toEqual([]);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });
});

describe('scheduled turns (reminders / watch notifications)', () => {
  it('renders the stored input in place of new messages', async () => {
    h.sqlHook = (q) => (q.includes('scheduled_turn_inputs') ? [{ source: 'reminder', input: '<reminder id="r_9" owner="<@U1>">check the release</reminder>' }] : undefined);
    h.model = mockModel([replyStep('<@U1> time to check the release'), textStep('')]);
    await runFrontTurn(turn({ id: 70, kind: 'scheduled', messageTs: [] }), io(true).io);
    const prompt = JSON.stringify(h.model.doStreamCalls[0].prompt.filter((m: any) => m.role === 'user'));
    expect(prompt).toContain('check the release');
    expect(prompt).not.toContain('<new_messages');
    expect(h.slack.some((c) => c.method === 'chat.startStream' || c.method === 'chat.postMessage')).toBe(true);
  });
});

// Review #2: a confirmation outcome must not depend on the model. Silent, failing or stopped outcome turns post the
// code-written fallback (never the generic "couldn't come up with a reply" / error texts).
describe('confirmation outcome turns (send_message / coding-agent launch)', () => {
  const outcomeRow = (fallback: string | null, source = 'send') => (q: string) =>
    q.includes('scheduled_turn_inputs') ? [{ source, input: '<send_outcome id="p1" status="sent"/>', fallback }] : undefined;
  const posts = () => h.slack.filter((c) => c.method === 'chat.postMessage').map((c) => c.args.text);
  const failing = () =>
    new MockLanguageModelV4({
      doStream: async () => {
        throw Object.assign(new Error('model down'), { isRetryable: false });
      },
    });

  it('a silent outcome turn posts the fallback instead of the generic text', async () => {
    h.sqlHook = outcomeRow('sent ✓ https://x.slack.com/archives/C9/p1');
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 80, kind: 'scheduled', messageTs: [] }), io(true).io);
    expect(posts()).toEqual(['sent ✓ https://x.slack.com/archives/C9/p1']);
    expect(h.events.find((e) => e.type === 'reply')?.payload).toMatchObject({ fallback: true, outcome: true });
  });

  it('a failing outcome turn posts the fallback and does not throw (no "Something broke")', async () => {
    h.sqlHook = outcomeRow('sent ✓ https://x.slack.com/archives/C9/p1');
    h.model = failing();
    await expect(runFrontTurn(turn({ id: 81, kind: 'scheduled', messageTs: [] }), io(true).io)).resolves.toBeUndefined();
    expect(posts()).toEqual(['sent ✓ https://x.slack.com/archives/C9/p1']);
  });

  it('a stopped outcome turn still posts the factual fallback', async () => {
    h.sqlHook = outcomeRow('sent ✓ https://x.slack.com/archives/C9/p1');
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 84, kind: 'scheduled', messageTs: [] }), { ...io(true).io, stopRequested: async () => true });
    expect(posts()).toEqual(['sent ✓ https://x.slack.com/archives/C9/p1']);
  });

  it('no fallback (cancel): silent or failing posts nothing at all', async () => {
    h.sqlHook = outcomeRow(null);
    h.model = mockModel([textStep('')]);
    await runFrontTurn(turn({ id: 82, kind: 'scheduled', messageTs: [] }), io(true).io);
    h.model = failing();
    await expect(runFrontTurn(turn({ id: 83, kind: 'scheduled', messageTs: [] }), io(true).io)).resolves.toBeUndefined();
    expect(posts()).toEqual([]);
  });

  it("the agent's own reply means no fallback", async () => {
    h.sqlHook = outcomeRow('sent ✓ https://x.slack.com/archives/C9/p1');
    h.model = mockModel([replyStep('sent, here it is: https://x.slack.com/archives/C9/p1'), textStep('')]);
    await runFrontTurn(turn({ id: 85, kind: 'scheduled', messageTs: [] }), io(true).io);
    expect(h.slack.filter((c) => c.method === 'chat.postMessage' && c.args.text?.startsWith('sent ✓'))).toHaveLength(0);
  });
});

// Prod: the user said stop, the bot cancelled the round, and the results turn started it again from the original
// request. Results turns see what changed since the round started and may end silently when a task was cancelled.
describe('synthesis turns after a cancellation', () => {
  const fallbacks = () => h.slack.filter((c) => c.method === 'chat.postMessage' && /couldn't come up with a reply/.test(String(c.args.text)));
  const runRow = (id: number, status: string) => ({ id, subagentId: `sa_${id}`, title: `Task ${id}`, ownerId: 'U1', status, instructions: 'x', result: status === 'complete' ? 'r' : null, error: null, isResume: false });
  const rows = (runs: any[], since = true) => (q: string) => {
    if (q.includes('from runs r join subagents')) return runs;
    if (!since) return undefined;
    if (q.includes('from cards c join turns t')) return [{ id: 40, threadId: 'C1:100.000001', messageTs: ['100.000002'], startedAt: new Date(100_002_000), createdAt: new Date(100_002_000), finishedAt: new Date(100_003_000) }];
    if (q.includes('thread_inbox i where i.turn_id')) return [{ ts: '100.000005', userId: 'U1', botId: null }];
    if (q.includes('from thread_events e left join subagents')) return [{ type: 'cancel', actor: 'U1', payload: { subagentId: 'sa_2', turnId: 41 }, createdAt: new Date(100_006_000), title: 'Task 2', turnTs: ['100.000005'] }];
    return undefined;
  };

  it('the context lists what happened since the round started; the instruction says to go by the latest', async () => {
    h.sqlHook = rows([runRow(1, 'complete'), runRow(2, 'cancelled')]);
    h.model = mockModel([toolStep(['end_turn', {}])]);
    await runFrontTurn(turn({ id: 150, kind: 'synthesis', cardId: 5, messageTs: [], isMention: false }), io(false).io);
    const t = turnText();
    expect(t).toContain('<since_round_start note');
    expect(t).toContain('Since this round started');
    expect(t).toContain('- <@U1> wrote [100.000005]\n- you cancelled sa_2 "Task 2" (in your turn for [100.000005])');
    expect(t).toContain("go by the latest: don't start new rounds for anything withdrawn");
    // Mixed card (one task cancelled): ending silently is allowed.
    expect(fallbacks()).toHaveLength(0);
  });

  it('nothing since the round started: no block', async () => {
    h.sqlHook = rows([runRow(1, 'complete')], false);
    h.model = mockModel([replyStep('Here is what they found.'), textStep('')]);
    await runFrontTurn(turn({ id: 151, kind: 'synthesis', cardId: 5, messageTs: [], isMention: false }), io(false).io);
    expect(turnText()).not.toContain('<since_round_start note');
  });

  it('a silent synthesis with nothing cancelled and nobody writing since still gets the fallback', async () => {
    h.ctx = { newMessages: '' };
    h.sqlHook = rows([runRow(1, 'complete'), runRow(2, 'error')], false);
    h.model = mockModel([toolStep(['end_turn', {}])]);
    await runFrontTurn(turn({ id: 152, kind: 'synthesis', cardId: 5, messageTs: [], isMention: false }), io(false).io);
    expect(fallbacks()).toHaveLength(1);
  });

  it('a silent synthesis after someone wrote since the round started ("nvm, works") gets no fallback', async () => {
    h.ctx = { newMessages: '' };
    h.sqlHook = (q: string) => (q.includes('from thread_events e left join subagents') ? [] : rows([runRow(1, 'complete')])(q));
    h.model = mockModel([toolStep(['end_turn', {}])]);
    await runFrontTurn(turn({ id: 153, kind: 'synthesis', cardId: 5, messageTs: [], isMention: false }), io(false).io);
    expect(fallbacks()).toHaveLength(0);
  });

  it('previewLine: a live preview says how to post it; a waiting one says the link comes later', () => {
    const live = previewLine({ id: 'pv_ab12', status: 'live', url: 'https://x.workers.dev', expiresAt: new Date('2026-11-21T01:57:00Z'), error: null });
    expect(live).toContain('https://x.workers.dev');
    expect(live).toContain('live until 01:57 UTC');
    expect(live).toContain('preview: "pv_ab12"');
    const posted = previewLine({ id: 'pv_ab12', status: 'live', url: 'https://x.workers.dev', expiresAt: new Date('2026-11-21T01:57:00Z'), error: null, announcedAt: new Date() });
    expect(posted).toContain('already posted in the thread');
    expect(posted).not.toContain('preview: "pv_ab12"');
    expect(previewLine({ id: 'pv_ab12', status: 'awaiting_terms', url: null, expiresAt: null, error: null })).toMatch(/accept Cloudflare's terms/);
    expect(previewLine({ id: 'pv_ab12', status: 'refused', url: null, expiresAt: null, error: 'password form' })).toBe('- pv_ab12: refused (password form)');
  });

  it('peopleSpokeSince: only messages from people (not the bot, not other bots)', () => {
    const msg = (o: { userId: string | null; botId?: string | null; self?: boolean }) => ({ kind: 'message' as const, at: 1, ts: '1.000001', self: false, ...o });
    expect(peopleSpokeSince([])).toBe(false);
    expect(peopleSpokeSince([msg({ userId: 'UBOT', self: true })])).toBe(false);
    expect(peopleSpokeSince([msg({ userId: 'U9', botId: 'B9' })])).toBe(false);
    expect(peopleSpokeSince([msg({ userId: null, botId: 'B9' })])).toBe(false);
    expect(peopleSpokeSince([msg({ userId: 'U1' })])).toBe(true);
  });

  it('needsFallback: synthesis unless a task was cancelled or someone spoke since; other turns when mentioned', () => {
    expect(needsFallback({ kind: 'synthesis' }, { isMention: false }, false)).toBe(true);
    expect(needsFallback({ kind: 'synthesis' }, { isMention: false }, false, false)).toBe(true);
    expect(needsFallback({ kind: 'synthesis' }, { isMention: false }, false, true)).toBe(false);
    expect(needsFallback({ kind: 'synthesis' }, { isMention: true }, true)).toBe(false);
    expect(needsFallback({ kind: 'user' }, { isMention: true }, false)).toBe(true);
    expect(needsFallback({ kind: 'user' }, { isMention: false }, false)).toBe(false);
  });

  it("a turn that started runs re-checks its card at the end (a card it cancelled entirely is finished then)", async () => {
    h.model = mockModel([toolStep(['spawn_subagent', { tasks: [{ title: 'Pico 2 W', instructions: 'Research the Pico 2 W' }] }]), toolStep(['reply', { text: 'On it.' }])]);
    await runFrontTurn(turn({ id: 153 }), io().io);
    expect(h.synth).toEqual([[5, { turnOver: true }]]);
  });
});
