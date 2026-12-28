import '../tools/test-env.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LanguageModelV4 } from '@openrouter/ai-sdk-provider';
import { ModelChain, type Candidate } from './chain.js';
import { ProviderCooldown } from './failures.js';
import { watchedFetch } from './liveness.js';

type Part = { type: string; [k: string]: unknown };
type Impl = Partial<Pick<LanguageModelV4, 'doGenerate' | 'doStream'>>;
const HC_BUDGET_MSG = 'Request would exceed the OpenRouter top-up wait spending limit for today';
const refusal = { unified: 'content-filter', raw: 'refusal' };
const opts = { prompt: [] } as any;

const stream = (parts: Part[]) =>
  new ReadableStream<any>({
    start(c) {
      for (const p of parts) c.enqueue(p);
      c.close();
    },
  });
const streams = (parts: Part[]) => vi.fn(async () => ({ stream: stream(parts) }) as any);
const says = (text: string) => ({
  doStream: streams([{ type: 'stream-start', warnings: [] }, { type: 'text-start', id: '1' }, { type: 'text-delta', id: '1', delta: text }, { type: 'finish' }]),
  doGenerate: vi.fn(async () => ({ content: [{ type: 'text', text }] }) as any),
});
const httpError = (status: number, message = `HTTP ${status}`) => Object.assign(new Error(message), { statusCode: status });
const fails = (err: unknown) => {
  const f = vi.fn(async () => {
    throw err;
  });
  return { doStream: f, doGenerate: f };
};
const hangs = { doStream: vi.fn(() => new Promise<never>(() => {})), doGenerate: vi.fn(() => new Promise<never>(() => {})) };

/** Each model on an endpoint of its own unless given one. */
const cand = (id: string, impl: Impl, endpoint = new ProviderCooldown(`${id} endpoint`)): Candidate => ({
  model: { specificationVersion: 'v4', provider: 'p', modelId: id, supportedUrls: {}, ...impl } as LanguageModelV4,
  cooldowns: { endpoint, model: new ProviderCooldown(id) },
  timeoutMs: 1000,
});
const chain = (...c: [Candidate, ...Candidate[]]) => new ModelChain(c);
const read = async (m: ModelChain<Candidate>, o = opts) => {
  const out: Part[] = [];
  for await (const p of (await m.doStream(o)).stream as any) out.push(p);
  return out.map((p) => p.type + (p.delta ? `:${p.delta}` : ''));
};
const text = async (m: ModelChain<Candidate>, o = opts) => ((await m.doGenerate(o)).content[0] as any)?.text;

afterEach(() => void vi.useRealTimers());

describe('ModelChain', () => {
  it('uses the first model when it works', async () => {
    const b = says('b');
    const m = chain(cand('a', says('a')), cand('b', b));
    expect(await read(m)).toEqual(['stream-start', 'text-start', 'text-delta:a', 'finish']);
    expect(await text(m)).toBe('a');
    expect(m.current.model.modelId).toBe('a');
    expect(b.doStream).not.toHaveBeenCalled();
  });

  it('moves down the list until one works', async () => {
    const m = () => chain(cand('a', fails(httpError(500))), cand('b', fails(httpError(503))), cand('c', says('c')));
    expect(await read(m())).toContain('text-delta:c');
    expect(await text(m())).toBe('c');
    const errPart = chain(cand('a', { doStream: streams([{ type: 'stream-start' }, { type: 'error', error: httpError(503) }]) }), cand('b', says('b')));
    expect(await read(errPart)).toContain('text-delta:b');
    expect(errPart.current.model.modelId).toBe('b');
  });

  it('can fall back after an empty Responses reasoning block', async () => {
    const doStream = streams([{ type: 'reasoning-start', id: 'rs' }, { type: 'reasoning-end', id: 'rs' }, { type: 'error', error: httpError(503) }]);
    const m = chain(cand('a', { doStream }), cand('b', says('b')));
    expect(await read(m)).toEqual(['stream-start', 'text-start', 'text-delta:b', 'finish']);
  });

  it("fails with the last model's error when none works", async () => {
    const m = () => chain(cand('a', fails(httpError(500, 'first'))), cand('b', fails(httpError(500, 'last'))));
    await expect(m().doGenerate(opts)).rejects.toThrow('last');
    await expect(m().doStream(opts)).rejects.toThrow('last');
    const errPart = chain(cand('a', { doStream: streams([{ type: 'stream-start' }, { type: 'error', error: 'x' }]) }));
    expect(await read(errPart)).toEqual(['stream-start', 'error']);
  });

  it('stays on the model that answered for later calls', async () => {
    const a = { doGenerate: vi.fn().mockRejectedValueOnce(httpError(500)).mockResolvedValue({ content: [{ type: 'text', text: 'a' }] }) };
    const b = { doGenerate: vi.fn().mockResolvedValueOnce({ content: [{ type: 'text', text: 'b' }] }).mockRejectedValue(httpError(500)) };
    const m = chain(cand('a', a), cand('b', b), cand('c', fails(httpError(500))));
    expect(await text(m)).toBe('b');
    // b now fails: on to c, then back up to a.
    expect(await text(m)).toBe('a');
    expect(a.doGenerate).toHaveBeenCalledTimes(2);
    expect(b.doGenerate).toHaveBeenCalledTimes(2);
  });

  it('a spent budget skips every model on the endpoint, a rate limit only the one', async () => {
    const shared = new ProviderCooldown('hc');
    const [a, b, c] = [fails(httpError(429)), says('b'), says('c')];
    const list = [cand('a', a, shared), cand('b', b, shared), cand('c', c)] as [Candidate, ...Candidate[]];
    expect(await text(chain(...list))).toBe('b');
    expect(await text(chain(...list))).toBe('b');
    expect(a.doGenerate).toHaveBeenCalledTimes(1);

    const broke = new ProviderCooldown('hc');
    const spent = { doStream: streams([{ type: 'stream-start' }, { type: 'error', error: { code: 429, message: HC_BUDGET_MSG } }]) };
    const b2 = says('b');
    const list2 = [cand('a', spent, broke), cand('b', b2, broke), cand('c', c)] as [Candidate, ...Candidate[]];
    // Already within the call that finds out.
    expect(await read(chain(...list2))).toContain('text-delta:c');
    expect(await read(chain(...list2))).toContain('text-delta:c');
    expect(spent.doStream).toHaveBeenCalledTimes(1);
    expect(b2.doStream).not.toHaveBeenCalled();
  });

  it('still tries when everything is cooling down, soonest back first', async () => {
    const [a, b] = [cand('a', says('a')), cand('b', says('b'))];
    a.cooldowns.model.note({ kind: 'rate_limit', scope: 'model', until: Date.now() + 60_000, reason: '' });
    b.cooldowns.model.note({ kind: 'rate_limit', scope: 'model', until: Date.now() + 5_000, reason: '' });
    expect(await text(chain(a, b))).toBe('b');
  });

  it('a model that is cooling down is still better than none', async () => {
    const list = () => {
      const [a, b] = [cand('a', fails(httpError(503))), cand('b', says('b'))];
      b.cooldowns.endpoint.note({ kind: 'budget', scope: 'endpoint', until: Date.now() + 3_600_000, reason: '' });
      return [a, b] as [Candidate, ...Candidate[]];
    };
    expect(await text(chain(...list()))).toBe('b');
    expect(await read(chain(...list()))).toContain('text-delta:b');
  });

  it('goes back to a model for new runs once its cooldown is over', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-07T21:30:00Z'));
    const a = fails(httpError(429, HC_BUDGET_MSG));
    const list = [cand('a', a), cand('b', says('b'))] as [Candidate, ...Candidate[]];
    await text(chain(...list));
    vi.setSystemTime(new Date('2026-10-07T23:59:00Z'));
    await text(chain(...list));
    expect(a.doGenerate).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2026-10-08T00:00:01Z'));
    await text(chain(...list));
    expect(a.doGenerate).toHaveBeenCalledTimes(2);
  });

  it('a refusal (content filter) before any output goes to the next model without a cooldown', async () => {
    const a = {
      doStream: streams([{ type: 'stream-start', warnings: [] }, { type: 'custom', kind: 'anthropic.message_start' }, { type: 'finish', finishReason: refusal }]),
      doGenerate: vi.fn(async () => ({ content: [], finishReason: refusal }) as any),
    };
    const list = [cand('a', a), cand('b', says('b'))] as [Candidate, ...Candidate[]];
    expect(await read(chain(...list))).toContain('text-delta:b');
    expect(await text(chain(...list))).toBe('b');
    await text(chain(...list));
    expect(a.doGenerate).toHaveBeenCalledTimes(2);
    // Refused by all: the caller sees the refusal.
    expect(await read(chain(cand('a', a), cand('b', a)))).toEqual(['stream-start', 'custom', 'finish']);
  });

  it('a refusal is what the caller gets if every other model fails', async () => {
    const a = {
      doStream: streams([{ type: 'stream-start', warnings: [] }, { type: 'finish', finishReason: refusal }]),
      doGenerate: vi.fn(async () => ({ content: [], finishReason: refusal }) as any),
    };
    const errPart = { doStream: streams([{ type: 'error', error: 'x' }]), doGenerate: fails('x').doGenerate };
    for (const b of [fails(httpError(503)), errPart]) {
      const m = chain(cand('a', a), cand('b', b));
      expect(await read(m)).toEqual(['stream-start', 'finish']);
      expect(m.current.model.modelId).toBe('a');
      expect((await m.doGenerate(opts)).finishReason).toEqual(refusal);
    }
  });

  it('never switches once output has streamed', async () => {
    const b = says('b');
    const cut = chain(cand('a', { doStream: streams([{ type: 'text-start', id: '1' }, { type: 'text-delta', id: '1', delta: 'a' }, { type: 'error', error: 'x' }]) }), cand('b', b));
    expect(await read(cut)).toEqual(['text-start', 'text-delta:a', 'error']);
    const filtered = {
      doStream: streams([{ type: 'text-start', id: '1' }, { type: 'text-delta', id: '1', delta: 'a' }, { type: 'finish', finishReason: refusal }]),
      doGenerate: async () => ({ content: [{ type: 'text', text: 'a' }], finishReason: refusal }) as any,
    };
    expect(await read(chain(cand('a', filtered), cand('b', b)))).toEqual(['text-start', 'text-delta:a', 'finish']);
    expect(await text(chain(cand('a', filtered), cand('b', b)))).toBe('a');
    expect(b.doStream).not.toHaveBeenCalled();
    expect(b.doGenerate).not.toHaveBeenCalled();
  });

  it('gives up on a model that produces nothing in time, and skips it for a while', async () => {
    vi.useFakeTimers();
    const run = async <T>(p: Promise<T>, ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      return p;
    };
    const a = cand('a', hangs);
    expect(await run(read(chain(a, cand('b', says('b')))), 1000)).toContain('text-delta:b');
    expect(a.cooldowns.model.active()).toBe(true);
    // Connected, then silent; every preamble part restarts the clock.
    const slow = {
      doStream: async () => ({
        stream: new ReadableStream<any>({
          start(c) {
            c.enqueue({ type: 'stream-start', warnings: [] });
            setTimeout(() => c.enqueue({ type: 'text-start', id: '1' }), 800);
          },
        }),
      }) as any,
    };
    const p = read(chain(cand('a', slow), cand('b', says('b'))));
    let done = false;
    void p.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(1700);
    expect(done).toBe(false);
    expect(await run(p, 200)).toContain('text-delta:b');
    // Not streamed: twice the time, for the whole answer.
    expect(await run(text(chain(cand('a', hangs), cand('b', says('b')))), 2000)).toBe('b');
    const alone = expect(chain(cand('a', hangs)).doGenerate(opts)).rejects.toThrow('a: no output for 2s');
    await vi.advanceTimersByTimeAsync(2000);
    await alone;
  });

  it('waits longer for a stream that is alive without output, but not forever', async () => {
    vi.useFakeTimers();
    // Keep-alives the provider doesn't pass on: only watchedFetch sees them.
    const alive = (answerAfter: number) => ({
      doStream: async () => {
        vi.stubGlobal('fetch', async () => {
          const body = new ReadableStream<Uint8Array>({ start: (c) => void setInterval(() => c.enqueue(new Uint8Array(1)), 500) });
          return new Response(body);
        });
        const res = await watchedFetch('http://x');
        void res.body!.pipeTo(new WritableStream());
        return {
          stream: new ReadableStream<any>({
            start: (c) => void setTimeout(() => (c.enqueue({ type: 'text-delta', id: '1', delta: 'a' }), c.close()), answerAfter),
          }),
        } as any;
      },
    });
    const thinks = read(chain(cand('a', alive(3500)), cand('b', says('b'))));
    await vi.advanceTimersByTimeAsync(3500);
    expect(await thinks).toEqual(['text-delta:a']);
    const stuck = read(chain(cand('a', alive(60_000)), cand('b', says('b'))));
    await vi.advanceTimersByTimeAsync(4000);
    expect(await stuck).toContain('text-delta:b');
    vi.unstubAllGlobals();
  });

  it("shares out the caller's time limit, so a hung model leaves some for the next", async () => {
    vi.useFakeTimers();
    const a = cand('a', hangs);
    const signal = new AbortController().signal;
    const p = text(new ModelChain([a, cand('b', says('b'))], 900), { ...opts, abortSignal: signal });
    await vi.advanceTimersByTimeAsync(600);
    expect(await p).toBe('b');
    // It may just be slow: other jobs, with more time, still start with it.
    expect(a.cooldowns.model.active()).toBe(false);
  });

  it('leaves a stream alone once it produces output, however slow', async () => {
    vi.useFakeTimers();
    const slow = {
      doStream: async () => ({
        stream: new ReadableStream<any>({
          start(c) {
            c.enqueue({ type: 'text-delta', id: '1', delta: 'a' });
            setTimeout(() => (c.enqueue({ type: 'finish' }), c.close()), 60_000);
          },
        }),
      }) as any,
    };
    const p = read(chain(cand('a', slow), cand('b', says('b'))));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await p).toEqual(['text-delta:a', 'finish']);
  });

  it("an aborted call isn't a failure: no fallback, no cooldown", async () => {
    const ac = new AbortController();
    const b = says('b');
    const a = cand('a', { doGenerate: (o) => new Promise((_, reject) => o.abortSignal!.addEventListener('abort', () => reject(new Error('aborted')))) });
    const p = chain(a, cand('b', b)).doGenerate({ ...opts, abortSignal: ac.signal });
    ac.abort();
    await expect(p).rejects.toThrow('aborted');
    expect(b.doGenerate).not.toHaveBeenCalled();
    expect(a.cooldowns.model.active()).toBe(false);
  });
});
