import '../tools/test-env.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateText, streamText } from 'ai';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../config.js';
import { forOpenAI } from './clients.js';
import { resetModelsConfig, SLOTS } from './config.js';
import { resetProviderCooldowns, slotInfo, slotModel } from './index.js';

/** A stand-in for all three kinds of endpoint: records the requests, fails the models it is told to. */
let server: Server;
let base: string;
let seen: { url: string; headers: IncomingMessage['headers']; body: any }[] = [];
let failing: Record<string, number> = {};
const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };

function answer(url: string, body: any): string {
  const text = `from ${body.model}`;
  if (url.endsWith('/messages')) return JSON.stringify({ type: 'message', id: 'm', model: body.model, role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } });
  if (!body.stream) return JSON.stringify({ id: 'c', created: 1, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage });
  const chunk = (o: object) => `data: ${JSON.stringify({ id: 'c', created: 1, model: body.model, ...o })}\n\n`;
  return chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: text } }] }) + chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + chunk({ choices: [], usage }) + 'data: [DONE]\n\n';
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    seen.push({ url: req.url!, headers: req.headers, body });
    const status = failing[body.model];
    res.writeHead(status ?? 200, { 'content-type': body.stream && !status ? 'text/event-stream' : 'application/json' });
    res.end(status ? JSON.stringify({ error: { message: 'nope', code: status } }) : answer(req.url!, body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => void server.close());

const saved = env.MODELS_FILE;
let dir: string;
const configure = (front: string[]) => {
  const slot = { models: ['luna'] };
  const path = join(dir, `${Math.random()}.json`);
  writeFileSync(
    path,
    JSON.stringify({
      endpoints: {
        an: { api: 'anthropic', url: `${base}/an`, keyEnv: 'TEST_AN_KEY' },
        or: { api: 'openrouter', url: `${base}/or`, keyEnv: 'TEST_OR_KEY' },
        oa: { api: 'openai', url: `${base}/oa` },
        open: { api: 'anthropic', url: `${base}/open` },
      },
      models: {
        haiku: { endpoint: 'an', id: 'claude-haiku-5-5', fallbackFooter: true },
        'haiku-or': { endpoint: 'or', id: 'anthropic/claude-haiku-5.5', fallbackFooter: true },
        luna: { endpoint: 'or', id: 'openai/gpt-6-luna', fallbackFooter: true },
        quiet: { endpoint: 'oa', id: 'quiet' },
        keyless: { endpoint: 'open', id: 'claude-local-1' },
      },
      slots: { ...Object.fromEntries(SLOTS.map((s) => [s, slot])), front: { models: front, effort: 'medium' } },
    }),
  );
  (env as any).MODELS_FILE = path;
  resetModelsConfig();
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'models-'));
  vi.stubEnv('TEST_AN_KEY', 'an-key');
  vi.stubEnv('TEST_OR_KEY', 'or-key');
  vi.stubEnv('ANTHROPIC_API_KEY', 'must-not-leak');
  seen = [];
  failing = {};
  resetProviderCooldowns();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true });
  (env as any).MODELS_FILE = saved;
  resetModelsConfig();
});

const ask = async (llm: ReturnType<typeof slotModel>) => (await generateText({ model: llm.model, prompt: 'hi', maxOutputTokens: 20, maxRetries: 0, providerOptions: llm.options() })).text;

describe('slotModel', () => {
  it("speaks each endpoint's format with its key, at the slot's effort", async () => {
    configure(['haiku']);
    expect(await ask(slotModel('front'))).toBe('from claude-haiku-5-5');
    expect(seen[0]).toMatchObject({ url: '/an/messages', headers: { 'x-api-key': 'an-key' }, body: { thinking: { type: 'adaptive' }, output_config: { effort: 'medium' } } });
    configure(['luna']);
    expect(await ask(slotModel('front'))).toBe('from openai/gpt-6-luna');
    expect(seen[1]).toMatchObject({ url: '/or/chat/completions', headers: { authorization: 'Bearer or-key' }, body: { reasoning: { effort: 'medium' }, max_tokens: 20 } });
    configure(['quiet']);
    expect(await ask(slotModel('front'))).toBe('from quiet');
    expect(seen[2]).toMatchObject({ url: '/oa/chat/completions', body: { reasoning_effort: 'medium', max_tokens: 20 } });
    expect(seen[2]!.headers.authorization).toBeUndefined();
  });

  it("never sends another provider's key to an endpoint that has none", async () => {
    configure(['keyless']);
    await ask(slotModel('front'));
    expect(seen[0]!.headers['x-api-key']).toBe('none');
    expect(JSON.stringify(seen[0])).not.toContain('must-not-leak');
  });

  it("a job's own effort wins over the slot's", async () => {
    configure(['luna']);
    const llm = slotModel('front');
    expect(llm.options()).toEqual({ smasnug: { effort: 'medium' } });
    expect(llm.options({ effort: 'none', parallelToolCalls: true })).toEqual({ smasnug: { effort: 'none', parallelToolCalls: true } });
  });

  it('reports who answered, streamed or not, and names a stand-in for the footer', async () => {
    configure(['haiku', 'luna']);
    failing = { 'claude-haiku-5-5': 500 };
    const llm = slotModel('front');
    expect([llm.servedId, llm.fallbackName]).toEqual(['claude-haiku-5-5', null]);
    const r = streamText({ model: llm.model, prompt: 'hi', maxRetries: 0, providerOptions: llm.options() });
    expect(await r.text).toBe('from openai/gpt-6-luna');
    expect((await r.usage).inputTokens).toBe(3);
    expect([llm.servedId, llm.fallbackName]).toEqual(['openai/gpt-6-luna', 'GPT-6 Luna']);
  });

  it('no footer for the same model on another endpoint, for a model that opts out, or for the first choice', async () => {
    failing = { 'claude-haiku-5-5': 500 };
    for (const [front, id] of [
      [['haiku', 'haiku-or'], 'anthropic/claude-haiku-5.5'],
      [['haiku', 'quiet'], 'quiet'],
      [['luna', 'haiku'], 'openai/gpt-6-luna'],
    ] as const) {
      configure([...front]);
      const llm = slotModel('front');
      await ask(llm);
      expect([llm.servedId, llm.fallbackName]).toEqual([id, null]);
    }
  });

  it('new runs know what earlier ones found out', async () => {
    configure(['haiku', 'luna']);
    failing = { 'claude-haiku-5-5': 402 };
    await ask(slotModel('front'));
    await ask(slotModel('front'));
    expect(seen.map((s) => s.body.model)).toEqual(['claude-haiku-5-5', 'openai/gpt-6-luna', 'openai/gpt-6-luna']);
  });
});

describe('slotInfo', () => {
  it('names the first model and the different ones behind it', () => {
    configure(['haiku', 'haiku-or', 'luna']);
    expect(slotInfo('front')).toEqual({ id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', standIns: ['GPT-6 Luna'] });
    expect(slotInfo('child')).toEqual({ id: 'openai/gpt-6-luna', name: 'GPT-6 Luna', standIns: [] });
  });
});

describe('forOpenAI', () => {
  it('uses the new token limit field, and drops sampling when the model reasons', () => {
    expect(forOpenAI({ model: 'm', max_tokens: 5, temperature: 0, top_p: 1, reasoning_effort: 'low' })).toEqual({ model: 'm', max_completion_tokens: 5, reasoning_effort: 'low' });
    expect(forOpenAI({ model: 'm', temperature: 0, reasoning_effort: 'none' })).toEqual({ model: 'm', temperature: 0, reasoning_effort: 'none' });
    expect(forOpenAI({ model: 'm', max_tokens: 5, temperature: 0 })).toEqual({ model: 'm', max_completion_tokens: 5, temperature: 0 });
  });
});
