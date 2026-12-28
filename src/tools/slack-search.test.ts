/**
 * slack_search: the short-lived result cache (public matches only, re-checked on a hit),
 * in-flight sharing, the busy result, the per-priority wait caps and the soft per-run budget note. The limiter itself is covered in
 * src/core/slack-limiter.test.ts and, end to end with the fake Slack, in slack-search.int.test.ts.
 */
import './test-env.js';
import { afterAll, describe, expect, it } from 'vitest';
import { sql } from '../db/index.js';
import { limits } from '../config.js';
import { redis } from '../core/redis.js';
import { addFakeHandler, fakeSlackError } from '../core/slack-fake.js';
import { SlackBusyError } from '../core/slack.js';
import { threadIdOf } from '../core/events.js';
import { toolsFor, type ToolContext } from '../core/tools.js';
import { getUserNames } from '../context/users.js';
import './index.js';
import { channelFromSlack } from './directory/fields.js';
import { handleDirectoryEvent } from './directory/events.js';
import { upsertChannels } from './directory/store.js';
import { channelVisibility, formatSearchMatch, formatSearchMatches, searchBudgetNote, searchBusyText, searchCacheKey, searchQueuedText, SEARCH_DEFER_EXTRA, type DeferredJob, searchUserIds, slackBusyText, slackMaxWaitMs, slackWaitOpts, SLACK_WAIT_EXTRA, slimMatch } from './slack-search.js';

const r = Math.random().toString(36).slice(2, 8).toUpperCase();
const channel = `C2SS${r}`;
const rootTs = '1790000000.000100';
const threadId = threadIdOf(channel, rootTs);
const PUB = `C2SSPUB${r}`;
const PUB2 = `C2SSPUBB${r}`;
const PRIV = `C2SSPRIV${r}`;
const ctx = (extras: Record<string, unknown> = {}): Omit<ToolContext, 'role'> => ({
  threadId,
  channelId: channel,
  threadTs: rootTs,
  speakerId: `U2SS${r}`,
  turnId: 1,
  extras,
});
const exec = (t: any, input: any) => t.execute(input, { toolCallId: 'tc1', messages: [] });

const match = (n: string, chan: string, text: string, extra: any = {}) => ({
  channel: { id: chan, name: chan === PUB ? 'ship' : 'other', is_private: false },
  user: 'U2SSBOB',
  username: 'bob',
  ts: `17900000${n}.000100`,
  text,
  permalink: `https://fixture.slack.com/archives/${chan}/p17900000${n}000100`,
  iid: 'x',
  team: 'T0',
  blocks: [{ type: 'rich_text' }],
  ...extra,
});

const MATCHES = [
  match('01', PUB, 'the cache plan <@U2SSALICE>', {
    attachments: [{ is_share: true, author_name: 'Carol', text: 'forwarded body' }],
    previous_2: { ts: '1790000000.000001', user: 'U2SSBOB', text: 'two before' },
    previous: { ts: '1790000000.000002', user: 'U2SSBOB', text: '## hidden neighbour' },
    next: { ts: '1790000002.000001', user: 'U2SSALICE', text: 'right after' },
    next_2: { ts: '1790000002.000002', user: 'U2SSALICE', text: 'from elsewhere', channel: 'C0OTHER' },
  }),
  match('02', PRIV, 'private plan'),
  match('03', PUB2, '## hidden hit'),
  match('04', PUB2, 'a reply', { permalink: `https://fixture.slack.com/archives/${PUB2}/p1790000004000100?thread_ts=1790000003.000100` }),
];

/** Hits for the "people" query, and the profiles of who they name. */
const PEOPLE: Record<string, any> = {
  [`U2SSP1${r}`]: { profile: { display_name: 'Pat', real_name: 'Patricia Long', pronouns: 'they/them', title: 'Designer' } },
  [`U2SSP2${r}`]: { profile: { display_name: 'Quinn', pronouns: 'she/her' } },
  [`U2SSP3${r}`]: { profile: { display_name: 'Plain' } },
  [`U2SSP4${r}`]: { is_bot: true, profile: { display_name: 'Helper', title: 'I am a bot' } },
};
const PEOPLE_MATCHES = [
  match('11', PUB, `thanks <@U2SSP2${r}>`, { user: `U2SSP1${r}`, next: { ts: '1790000011.000200', user: `U2SSP3${r}`, text: 'nice' } }),
  match('12', PUB, 'again', { user: `U2SSP1${r}`, next: { ts: '1790000012.000200', user: `U2SSP4${r}`, text: 'beep' } }),
];

let searchCalls: { query: string; sort: string; sortDir: string }[] = [];
let busyQueries = new Set<string>();
/** Busy on the first call only (a quick try that gets queued; the queued search then gets a slot). */
let busyOnce = new Set<string>();
let slowQuery = '';
const removers = [
  addFakeHandler(async (method, args) => {
    if (method === 'conversations.info' && [PUB, PUB2, PRIV].includes(String(args.channel))) {
      return { ok: true, channel: { id: args.channel, name: args.channel === PUB ? 'ship' : 'lounge', is_channel: true, is_private: args.channel === PRIV } };
    }
    if (method === 'users.info' && PEOPLE[String(args.user)]) return { ok: true, user: { id: args.user, name: 'handle', ...PEOPLE[String(args.user)] } };
    if (method !== 'search.messages' || !String(args.query).startsWith(`ss${r}`)) return undefined;
    const q = String(args.query);
    searchCalls.push({ query: q, sort: String(args.sort), sortDir: String(args.sort_dir) });
    if (busyQueries.has(q)) throw new SlackBusyError('slack:rl:user:search.messages', 42_000);
    if (busyOnce.delete(q)) throw new SlackBusyError('slack:rl:user:search.messages', 20_000);
    if (q === slowQuery) await new Promise((res) => setTimeout(res, 150));
    return { ok: true, messages: { total: 999, matches: q.endsWith(' people') ? PEOPLE_MATCHES : MATCHES } };
  }),
];
const q = (s: string) => `ss${r} ${s}`;

afterAll(async () => {
  for (const rm of removers) rm();
  await sql`delete from directory_channels where id like ${`C2SSDIR%${r}`}`;
  await sql.end();
});

describe('slimMatch', () => {
  it('keeps exactly what the tool shows: same rendering, no extra fields, no `##` or foreign context', async () => {
    const full = [MATCHES[0], MATCHES[3]];
    const slim = full.map(slimMatch);
    const names = await getUserNames(searchUserIds(full));
    expect(formatSearchMatches(slim, names).text).toBe(formatSearchMatches(full, names).text);
    expect(searchUserIds(slim).sort()).toEqual(searchUserIds(full).sort());
    const json = JSON.stringify(slim);
    for (const gone of ['hidden neighbour', 'from elsewhere', 'blocks', 'iid', 'team', 'is_private']) expect(json).not.toContain(gone);
    expect(json).toContain('forwarded body');
  });

  it('keeps files (for file ids); results show registered ids, else plain placeholders', () => {
    const m = {
      channel: { id: 'C1', name: 'design' },
      user: 'U1',
      ts: '1790000001.000100',
      text: 'logo',
      permalink: 'https://x.slack.com/archives/C1/p1790000001000100',
      files: [{ id: 'FL', name: 'logo.png', mimetype: 'image/png', url_private: 'https://files.slack.com/l', size: 5, extra: 'x' }],
      next: { ts: '1790000001.000200', user: 'U2', text: 'nice', files: [{ id: 'FN', name: 'other.png' }] },
    };
    const slim = slimMatch(m);
    expect(slim.files).toEqual([{ id: 'FL', name: 'logo.png', mimetype: 'image/png', url_private: 'https://files.slack.com/l', size: 5 }]);
    expect(slim.next.files).toEqual([{ id: 'FN', name: 'other.png' }]);
    expect(slimMatch({ ...m, files: undefined, next: undefined })).not.toHaveProperty('files');
    const names = new Map([['U1', 'Sam']]);
    const files = new Map([['FL', { id: 'file_abcdefghij', name: 'logo.png', mime: 'image/png', description: null }]]);
    const out = formatSearchMatch(slim, 0, names, files);
    expect(out).toContain('logo [file file_abcdefghij: logo.png, image, from <@U1|Sam>]');
    expect(out).toContain('nice [file: other.png]');
  });
});

describe('slack_search people', () => {
  it('lists pronouns and title once per person the results name, only for those who set them; no bots', async () => {
    const out: string = await exec(toolsFor('child', ctx()).slack_search, { query: q('people') });
    const [hits, people] = out.split('People in these results (pronouns, title; user-written):\n');
    expect(hits).toContain(`<@U2SSP1${r}|Pat>`);
    expect(hits).not.toContain('they/them');
    expect(people!.split('\n').slice(0, 2)).toEqual([`<@U2SSP1${r}|Pat> — they/them, Designer`, `<@U2SSP2${r}|Quinn> — she/her`]);
    expect(people).not.toMatch(/Plain|Helper|Patricia/);
  });

  it('no list when nobody named set either', async () => {
    const out: string = await exec(toolsFor('child', ctx()).slack_search, { query: q('nobody') });
    expect(out).toContain('(2 shown, public channels only)');
    expect(out).not.toContain('People in these results');
  });
});

describe('slack_search cache', () => {
  it('serves an identical search from the cache; a different sort is a different search', async () => {
    searchCalls = [];
    const tool = toolsFor('child', ctx()).slack_search;
    const first: string = await exec(tool, { query: q('plan') });
    expect(first).toContain('(2 shown, public channels only)');
    expect(first).not.toMatch(/private plan|hidden|999/);
    const again: string = await exec(toolsFor('front', ctx()).slack_search, { query: q('plan') });
    expect(again).toBe(first);
    expect(searchCalls).toHaveLength(1);
    await exec(tool, { query: q('plan'), sort: 'oldest' });
    expect(searchCalls).toHaveLength(2);
    expect(searchCalls[1]).toMatchObject({ sort: 'timestamp', sortDir: 'asc' });
    // Stored: only the public, slimmed matches, with a short TTL.
    const key = searchCacheKey(q('plan'), undefined);
    const stored = JSON.parse((await redis.get(key))!);
    expect(stored.map((m: any) => m.channel.id)).toEqual([PUB, PUB2]);
    expect(JSON.stringify(stored)).not.toMatch(/private plan|hidden/);
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(limits.slackSearchCacheTtlS);
  });

  it('re-checks cached matches against channel visibility (a channel that went private drops out)', async () => {
    searchCalls = [];
    await exec(toolsFor('child', ctx()).slack_search, { query: q('visibility') });
    await redis.set(`slack:chanvis:${PUB2}`, 'private', 'EX', 60);
    try {
      const out: string = await exec(toolsFor('child', ctx()).slack_search, { query: q('visibility') });
      expect(searchCalls).toHaveLength(1);
      expect(out).toContain('(1 shown, public channels only)');
      expect(out).not.toContain(PUB2);
    } finally {
      await redis.del(`slack:chanvis:${PUB2}`);
    }
  });

  it('concurrent identical searches share one Slack call', async () => {
    searchCalls = [];
    slowQuery = q('concurrent');
    const tools = [0, 1, 2].map(() => toolsFor('child', ctx()).slack_search);
    const outs: string[] = await Promise.all(tools.map((t) => exec(t, { query: q('concurrent') })));
    expect(searchCalls).toHaveLength(1);
    expect(new Set(outs).size).toBe(1);
  });
});

describe('slack_search busy + budget', () => {
  it('a full rate limiter gives a model-facing busy result (not an error), and nothing is cached', async () => {
    busyQueries.add(q('busy'));
    const out: string = await exec(toolsFor('child', ctx()).slack_search, { query: q('busy') });
    expect(out).toBe(searchBusyText(42_000));
    expect(out).toContain('~42s until a slot frees');
    expect(out).toMatch(/ask_thread \/ read_public_thread \/ read_public_channel/);
    expect(await redis.exists(searchCacheKey(q('busy'), undefined))).toBe(0);
  });

  it('after the soft budget, results in a subagent run carry an advisory note; the searches still run', async () => {
    const tool = toolsFor('child', ctx()).slack_search;
    const budget = limits.slackSearchSoftBudgetPerRun;
    for (let i = 1; i <= budget; i++) expect(await exec(tool, { query: q(`budget ${i}`) })).not.toContain('[Note:');
    const over: string = await exec(tool, { query: q('budget over') });
    expect(over).toContain('(2 shown, public channels only)');
    expect(over).toContain(`that's ${budget + 1} searches in this run`);
    // Front-agent turns don't get the note.
    const front = toolsFor('front', ctx()).slack_search;
    for (let i = 1; i <= budget + 1; i++) expect(await exec(front, { query: q(`budget ${i}`) })).not.toContain('[Note:');
  });

  it('searchBudgetNote / searchBusyText', () => {
    expect(searchBudgetNote(3, 12)).toBeNull();
    expect(searchBudgetNote(12, 12)).toBeNull();
    expect(searchBudgetNote(13, 12)).toMatch(/13 searches in this run/);
    expect(searchBusyText(200)).toContain('~1s');
    // Says when to retry (e.g. after a long 429 pause that outlasts even the background wait).
    expect(searchBusyText(45_000)).toMatch(/search again in ~45s/);
    expect(slackBusyText('that thread', 40_200)).toMatch(/try again in ~41s/);
  });
});

describe('slack_search queued in the background (subagent runs)', () => {
  const deferInto = (jobs: DeferredJob[], id: string | null = 'S1') => ({ [SEARCH_DEFER_EXTRA]: (job: DeferredJob) => (jobs.push(job), id) });

  it('a subagent search that can\'t get a slot soon is queued: "queued" at once, the job then runs the search', async () => {
    busyOnce.add(q('queued'));
    const jobs: DeferredJob[] = [];
    const out: string = await exec(toolsFor('child', ctx(deferInto(jobs))).slack_search, { query: q('queued') });
    expect(out).toBe(searchQueuedText('S1', q('queued'), 20_000));
    expect(out).toMatch(/Don't repeat it/);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.label).toBe(q('queued'));
    const results = await jobs[0]!.run(new AbortController().signal);
    expect(results).toContain(`Results for "${q('queued')}" (2 shown, public channels only)`);
  });

  it('a queued search that still finds Slack busy resolves to the busy text', async () => {
    busyQueries.add(q('queued busy'));
    const jobs: DeferredJob[] = [];
    await exec(toolsFor('child', ctx(deferInto(jobs))).slack_search, { query: q('queued busy') });
    expect(await jobs[0]!.run(new AbortController().signal)).toBe(searchBusyText(42_000));
    busyQueries.delete(q('queued busy'));
  });

  it('a full queue (defer → null) waits in the step as before', async () => {
    busyOnce.add(q('queue full'));
    const jobs: DeferredJob[] = [];
    const out: string = await exec(toolsFor('child', ctx(deferInto(jobs, null))).slack_search, { query: q('queue full') });
    expect(out).toContain(`Results for "${q('queue full')}"`);
  });

  it('front-agent turns never queue', async () => {
    busyQueries.add(q('front busy'));
    const jobs: DeferredJob[] = [];
    const out: string = await exec(toolsFor('front', ctx(deferInto(jobs))).slack_search, { query: q('front busy') });
    expect(out).toBe(searchBusyText(42_000));
    expect(jobs).toHaveLength(0);
    busyQueries.delete(q('front busy'));
  });
});

describe('per-priority wait caps', () => {
  it('interactive fails fast; background waits about one search window (30 s) plus a margin', () => {
    expect(slackMaxWaitMs('interactive', 'search')).toBe(limits.slackSearchMaxWaitMs);
    expect(slackMaxWaitMs('interactive', 'read')).toBe(limits.slackToolMaxWaitMs);
    expect(slackMaxWaitMs('background', 'search')).toBe(limits.slackSearchBackgroundMaxWaitMs);
    expect(slackMaxWaitMs('background', 'read')).toBe(limits.slackToolBackgroundMaxWaitMs);
    expect(slackMaxWaitMs('background')).toBe(limits.slackToolBackgroundMaxWaitMs);
    for (const ms of [limits.slackSearchBackgroundMaxWaitMs, limits.slackToolBackgroundMaxWaitMs]) {
      expect(ms).toBeGreaterThan(30_000);
      expect(ms).toBeLessThanOrEqual(35_000);
    }
    expect(limits.slackSearchMaxWaitMs).toBeLessThan(limits.slackSearchBackgroundMaxWaitMs);
    expect(limits.slackToolMaxWaitMs).toBeLessThan(limits.slackToolBackgroundMaxWaitMs);
  });

  it('slackWaitOpts: priority and cap by role, the run\'s wait callback, an explicit cap wins', () => {
    const onWait = () => {};
    expect(slackWaitOpts({ role: 'front', extras: {} }, 'search')).toEqual({ priority: 'interactive', maxWaitMs: limits.slackSearchMaxWaitMs });
    expect(slackWaitOpts({ role: 'front', extras: {} })).toEqual({ priority: 'interactive', maxWaitMs: limits.slackToolMaxWaitMs });
    expect(slackWaitOpts({ role: 'child', extras: { [SLACK_WAIT_EXTRA]: onWait } }, 'search')).toEqual({
      priority: 'background',
      maxWaitMs: limits.slackSearchBackgroundMaxWaitMs,
      onWait,
    });
    expect(slackWaitOpts({ role: 'child', extras: {} })).toEqual({ priority: 'background', maxWaitMs: limits.slackToolBackgroundMaxWaitMs });
    expect(slackWaitOpts({ role: 'child', extras: {} }, 1234).maxWaitMs).toBe(1234);
  });
});

describe('public-channel check: the directory first, conversations.info as the fail-closed fallback', () => {
  const id = (s: string) => `C2SSDIR${s}${r}`;
  const KNOWN = id('KNOWN');
  const UNKNOWN = id('UNKNOWN');
  const CONVERTED = id('CONV');
  const OLD = id('OLD');
  const NEWPUB = id('NEWPUB');
  const infoCalls: string[] = [];
  /** conversations.info answers for this block: 'public' | 'private' | 'ratelimited' (a non-definite error). */
  const answers = new Map<string, 'public' | 'private' | 'ratelimited'>();
  const remove = addFakeHandler((method, args) => {
    const ch = String(args.channel);
    if (method !== 'conversations.info' || !ch.startsWith('C2SSDIR')) return undefined;
    infoCalls.push(ch);
    const a = answers.get(ch);
    if (!a || a === 'ratelimited') throw fakeSlackError('ratelimited');
    return { ok: true, channel: { id: ch, name: `chan-${ch.toLowerCase()}`, is_channel: true, is_private: a === 'private' } };
  });
  afterAll(() => remove());
  const store = (cid: string) => upsertChannels([channelFromSlack({ id: cid, name: `dir-${cid.toLowerCase()}`, is_channel: true, is_private: false })!], { touch: true });
  const rowOf = async (cid: string) => (await sql<{ id: string }[]>`select id from directory_channels where id = ${cid}`)[0];

  it('a channel the directory knows as public is verified with no Slack call', async () => {
    await store(KNOWN);
    infoCalls.length = 0;
    const vis = await channelVisibility([KNOWN, KNOWN]);
    expect([...vis.names]).toEqual([[KNOWN, `dir-${KNOWN.toLowerCase()}`]]);
    expect(infoCalls).toEqual([]);
  });

  it('unknown to the directory and conversations.info fails: dropped (fail closed), not cached, nothing stored', async () => {
    infoCalls.length = 0;
    const vis = await channelVisibility([UNKNOWN]);
    expect(vis.names.size).toBe(0);
    expect(infoCalls).toEqual([UNKNOWN]);
    expect(await redis.get(`slack:chanvis:${UNKNOWN}`)).toBeNull();
    expect(await rowOf(UNKNOWN)).toBeUndefined();
  });

  it('unknown to the directory, conversations.info says public: kept and written through to the directory', async () => {
    answers.set(NEWPUB, 'public');
    const vis = await channelVisibility([NEWPUB]);
    expect(vis.names.get(NEWPUB)).toBe(`chan-${NEWPUB.toLowerCase()}`);
    expect(await rowOf(NEWPUB)).toBeDefined();
    // From the directory next time, even with the Redis verdict gone.
    await redis.del(`slack:chanvis:${NEWPUB}`);
    infoCalls.length = 0;
    expect((await channelVisibility([NEWPUB])).names.has(NEWPUB)).toBe(true);
    expect(infoCalls).toEqual([]);
  });

  it('converted to private: the private-channel message removes the row and the cached verdict; the check drops it', async () => {
    await store(CONVERTED);
    expect((await channelVisibility([CONVERTED])).names.has(CONVERTED)).toBe(true);
    expect(await handleDirectoryEvent({ type: 'message', channel: CONVERTED, channel_type: 'group', user: 'U1', text: 'invented text', ts: '1790000000.000200' })).toEqual(['channel:private']);
    expect(await rowOf(CONVERTED)).toBeUndefined();
    infoCalls.length = 0;
    expect((await channelVisibility([CONVERTED])).names.has(CONVERTED)).toBe(false);
    expect(infoCalls).toEqual([]); // the cached "not public" verdict answers
    // Once that expires: conversations.info, which now says private.
    await redis.del(`slack:chanvis:${CONVERTED}`);
    answers.set(CONVERTED, 'private');
    expect((await channelVisibility([CONVERTED])).names.has(CONVERTED)).toBe(false);
    expect(infoCalls).toEqual([CONVERTED]);
  });

  it('a cached "not public" verdict wins over a directory row', async () => {
    await store(KNOWN);
    await redis.set(`slack:chanvis:${KNOWN}`, 'private', 'EX', 60);
    try {
      expect((await channelVisibility([KNOWN])).names.has(KNOWN)).toBe(false);
    } finally {
      await redis.del(`slack:chanvis:${KNOWN}`);
    }
  });

  it('a row older than the trust window is re-verified; private now → dropped and the stale row removed', async () => {
    await store(OLD);
    await sql`update directory_channels set synced_at = now() - ${limits.directoryChannelTrustMaxAgeMs / 1000 + 60} * interval '1 second' where id = ${OLD}`;
    answers.set(OLD, 'private');
    infoCalls.length = 0;
    expect((await channelVisibility([OLD])).names.has(OLD)).toBe(false);
    expect(infoCalls).toEqual([OLD]);
    expect(await rowOf(OLD)).toBeUndefined();
  });
});
