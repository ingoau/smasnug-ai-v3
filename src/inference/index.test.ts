import '../tools/test-env.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateText, stepCountIs, streamText, tool } from 'ai';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { env } from '../config.js';
import { resetModelsConfig, SLOTS } from './config.js';
import { resetProviderCooldowns, slotInfo, slotModel } from './index.js';

/** Stand-in for Anthropic, OpenRouter and Chat Completions. Direct OpenAI tests stub fetch below. */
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

/** Hidden thinking: the block opens, then only keep-alives (`ping` events, SSE comments) until the answer. */
async function think(url: string, body: any, write: (s: string) => void): Promise<void> {
  const an = url.endsWith('/messages');
  const event = (e: { type: string; [k: string]: unknown }) => write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  if (an) {
    event({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: body.model, content: [], usage: { input_tokens: 3, output_tokens: 0 } } });
    event({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
  }
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (an) event({ type: 'ping' });
    else write(': OPENROUTER PROCESSING\n\n');
  }
  if (!an) return write(answer(url, body));
  event({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 's' } });
  event({ type: 'content_block_stop', index: 0 });
  event({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
  event({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: `from ${body.model}` } });
  event({ type: 'content_block_stop', index: 1 });
  event({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } });
  event({ type: 'message_stop' });
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    seen.push({ url: req.url!, headers: req.headers, body });
    const status = failing[body.model];
    res.writeHead(status ?? 200, { 'content-type': body.stream && !status ? 'text/event-stream' : 'application/json' });
    if (body.model.endsWith('thinker')) return void think(req.url!, body, (s) => res.write(s)).then(() => res.end());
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
        direct: { api: 'openai', url: 'https://api.openai.com/v1', keyEnv: 'TEST_OA_KEY' },
        open: { api: 'anthropic', url: `${base}/open` },
      },
      models: {
        haiku: { endpoint: 'an', id: 'claude-haiku-5-5', fallbackFooter: true },
        'haiku-or': { endpoint: 'or', id: 'anthropic/claude-haiku-5.5', fallbackFooter: true },
        luna: { endpoint: 'or', id: 'openai/gpt-6-luna', fallbackFooter: true },
        quiet: { endpoint: 'oa', id: 'quiet' },
        sol: { endpoint: 'direct', id: 'gpt-6.2-sol' },
        astra: { endpoint: 'direct', id: 'gpt-6.3-astra' },
        tuned: { endpoint: 'direct', id: 'ft:gpt-6-luna:org::example' },
        'thinker-an': { endpoint: 'an', id: 'claude-thinker', timeoutSec: 1 },
        'thinker-or': { endpoint: 'or', id: 'anthropic/claude-thinker', timeoutSec: 1 },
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
  vi.stubEnv('TEST_OA_KEY', 'oa-key');
  vi.stubEnv('ANTHROPIC_API_KEY', 'must-not-leak');
  seen = [];
  failing = {};
  resetProviderCooldowns();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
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

  it('leaves a model that is thinking alone, although nothing of it is streamed', async () => {
    for (const [key, id] of [['thinker-an', 'claude-thinker'], ['thinker-or', 'anthropic/claude-thinker']] as const) {
      configure([key, 'quiet']);
      const llm = slotModel('front');
      expect(await streamText({ model: llm.model, prompt: 'hi', providerOptions: llm.options() }).text).toBe(`from ${id}`);
      expect(llm.servedId).toBe(id);
    }
  }, 30_000);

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

describe('direct OpenAI Responses', () => {
  const tools = { lookup: tool({ inputSchema: z.object({ query: z.string().optional() }), execute: async () => 'found' }) };
  const lookup = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{}', status: 'completed' };
  const message = { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'done', annotations: [] }] };
  const response = { id: 'resp_1', created_at: 1, usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } };

  beforeEach(() => {
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      seen.push({ url, headers: Object.fromEntries(new Headers(init.headers)), body });
      if (body.stream) {
        const events = [
          { type: 'response.created', response: { ...response, model: body.model } },
          { type: 'response.output_item.added', output_index: 0, item: { ...lookup, arguments: '', status: 'in_progress' } },
          { type: 'response.function_call_arguments.delta', output_index: 0, item_id: lookup.id, delta: lookup.arguments },
          { type: 'response.output_item.done', output_index: 0, item: lookup },
          { type: 'response.completed', response },
        ];
        return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
      }
      const output = body.tools && seen.length === 1 ? [
        { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'encrypted' },
        lookup,
      ] : [message];
      return Response.json({ ...response, model: body.model, output });
    });
  });

  it('runs Sol with low effort and replays the tool call and encrypted reasoning without server storage', async () => {
    configure(['sol']);
    const llm = slotModel('front');
    const result = await generateText({
      model: llm.model, prompt: 'hi', tools, stopWhen: stepCountIs(2), maxRetries: 0, maxOutputTokens: 500,
      temperature: 0, topP: 1, providerOptions: llm.options({ effort: 'low', parallelToolCalls: false }),
    });
    expect(result.text).toBe('done');
    expect(seen[0]).toMatchObject({
      url: 'https://api.openai.com/v1/responses', headers: { authorization: 'Bearer oa-key' },
      body: {
        model: 'gpt-6.2-sol', store: false, reasoning: { effort: 'low' }, include: ['reasoning.encrypted_content'],
        tools: [{ type: 'function', name: 'lookup', strict: false }], parallel_tool_calls: false, max_output_tokens: 500,
      },
    });
    expect(seen[0]!.body.temperature).toBeUndefined();
    expect(seen[0]!.body.top_p).toBeUndefined();
    expect(seen[1]!.body.input).toMatchObject([
      { role: 'user' },
      { type: 'reasoning', encrypted_content: 'encrypted' },
      { type: 'function_call', call_id: 'call_1', name: 'lookup' },
      { type: 'function_call_output', call_id: 'call_1', output: 'found' },
    ]);
  });

  it('keeps configured reasoning on unfamiliar model IDs and respects the Responses token minimum', async () => {
    configure(['tuned']);
    const llm = slotModel('front');
    await generateText({ model: llm.model, prompt: 'hi', maxOutputTokens: 8, temperature: 0, providerOptions: llm.options({ parallelToolCalls: false }) });
    expect(seen[0]!.body).toMatchObject({ max_output_tokens: 16, reasoning: { effort: 'medium' }, include: ['reasoning.encrypted_content'] });
    expect(seen[0]!.body.temperature).toBeUndefined();
    expect(seen[0]!.body.parallel_tool_calls).toBeUndefined();
  });

  it('streams Astra at the slot effort with required tools', async () => {
    configure(['astra']);
    const llm = slotModel('front');
    const result = streamText({
      model: llm.model, prompt: 'hi', tools, toolChoice: 'required', maxRetries: 0,
      providerOptions: llm.options({ parallelToolCalls: true }),
    });
    expect(await result.toolResults).toMatchObject([{ toolName: 'lookup', output: 'found' }]);
    expect(seen[0]).toMatchObject({
      url: 'https://api.openai.com/v1/responses',
      body: { model: 'gpt-6.3-astra', stream: true, reasoning: { effort: 'medium' }, tool_choice: 'required', parallel_tool_calls: true },
    });
  });
});
