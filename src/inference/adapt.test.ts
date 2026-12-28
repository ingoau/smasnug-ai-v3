import { describe, expect, it } from 'vitest';
import { adaptCall, CLAUDE_MIN_OUTPUT_TOKENS, claudeEffort, modelOptions, type Dialect } from './adapt.js';

const HC_CLAUDE: Dialect = { api: 'openrouter', claude: true, reasoning: true };
const LUNA: Dialect = { api: 'openrouter', claude: false, reasoning: true };
const ANTHROPIC: Dialect = { api: 'anthropic', claude: true, reasoning: true };
const OPENAI: Dialect = { api: 'openai', claude: false, reasoning: true };
const breakpoints = (prompt: unknown) => (JSON.stringify(prompt).match(/"cacheControl"/g) ?? []).length;

describe('adaptCall', () => {
  const call = (extra: Record<string, unknown> = {}) =>
    ({
      prompt: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: [{ type: 'text', text: 'a' }] },
        { role: 'user', content: [{ type: 'text', text: 'b' }] },
      ],
      providerOptions: modelOptions({ effort: 'none', parallelToolCalls: true }),
      tools: [{ type: 'function', name: 't', inputSchema: {} }],
      toolChoice: { type: 'required' },
      temperature: 0,
      maxOutputTokens: 16,
      ...extra,
    }) as any;

  it('openrouter: only the settings are translated', () => {
    const out = adaptCall(call(), LUNA);
    expect(out.providerOptions).toEqual({ openrouter: { reasoning: { effort: 'none' }, usage: { include: true }, parallel_tool_calls: true } });
    expect(out).toMatchObject({ toolChoice: { type: 'required' }, temperature: 0, maxOutputTokens: 16 });
    expect(breakpoints(out.prompt)).toBe(0);
  });

  it('openrouter, Claude: effort at least low, no forced tools or sampling, room for thinking, cache breakpoints', () => {
    const out = adaptCall(call(), HC_CLAUDE);
    expect(out.providerOptions).toEqual({ openrouter: { reasoning: { effort: 'low' }, usage: { include: true }, parallel_tool_calls: true } });
    expect(out.toolChoice).toEqual({ type: 'auto' });
    expect(out.temperature).toBeUndefined();
    expect(out.maxOutputTokens).toBe(CLAUDE_MIN_OUTPUT_TOKENS);
    expect(out.prompt.map((m: any) => m.providerOptions?.anthropic?.cacheControl?.type)).toEqual(['ephemeral', undefined, undefined]);
    expect((out.prompt[2] as any).content[0].providerOptions.anthropic.cacheControl).toEqual({ type: 'ephemeral' });
  });

  it('anthropic, Claude: adaptive thinking that tolerates edited history', () => {
    const out = adaptCall(call({ providerOptions: modelOptions({ effort: 'medium', parallelToolCalls: false }) }), ANTHROPIC);
    expect(out.providerOptions).toEqual({
      anthropic: { thinking: { type: 'adaptive', blockBinding: { prefixMismatchBehavior: 'drop_block' } }, effort: 'medium', disableParallelToolUse: true },
    });
    expect(adaptCall(call({ providerOptions: undefined, maxOutputTokens: 9000 }), ANTHROPIC).maxOutputTokens).toBe(9000);
    expect(claudeEffort('minimal')).toBe('low');
    expect(claudeEffort('high')).toBe('high');
  });

  it('anthropic, another model: none of the Claude-only settings', () => {
    const out = adaptCall(call(), { ...ANTHROPIC, claude: false });
    expect(out.providerOptions).toEqual({ anthropic: {} });
    expect(out).toMatchObject({ toolChoice: { type: 'required' }, temperature: 0, maxOutputTokens: 16 });
    expect(breakpoints(out.prompt)).toBe(0);
  });

  it('openai: plain chat completions settings, parallel calls only next to tools, no cache markers even for Claude', () => {
    expect(adaptCall(call(), OPENAI).providerOptions).toEqual({ compat: { reasoningEffort: 'none', parallel_tool_calls: true } });
    expect(adaptCall(call({ tools: undefined }), OPENAI).providerOptions).toEqual({ compat: { reasoningEffort: 'none' } });
    const claude = adaptCall(call(), { ...OPENAI, claude: true });
    expect(claude.providerOptions).toMatchObject({ compat: { reasoningEffort: 'low' } });
    expect(claude).toMatchObject({ toolChoice: { type: 'auto' }, maxOutputTokens: CLAUDE_MIN_OUTPUT_TOKENS });
    expect(breakpoints(claude.prompt)).toBe(0);
  });

  it('reasoning: false never sends an effort', () => {
    for (const d of [LUNA, ANTHROPIC, OPENAI]) expect(JSON.stringify(adaptCall(call(), { ...d, reasoning: false }).providerOptions)).not.toMatch(/effort|thinking/i);
  });

  it("openai: another provider's reasoning isn't replayed, its own is", () => {
    const assistant = (...content: unknown[]) => ({ role: 'assistant', content });
    const own = { type: 'reasoning', text: 'mine' };
    const text = { type: 'text', text: 'x' };
    const prompt = [
      assistant({ type: 'reasoning', text: 'claude', providerOptions: { anthropic: { signature: 's' } } }, text),
      assistant({ type: 'reasoning', text: 'luna', providerOptions: { openrouter: { reasoning_details: [] } } }),
      assistant({ type: 'reasoning', text: '', providerOptions: { openai: { reasoningEncryptedContent: 'secret' } } }),
      assistant(own, text),
    ] as any;
    expect(adaptCall(call({ prompt }), OPENAI).prompt).toEqual([assistant(text), assistant(own, text)]);
    expect(adaptCall(call({ prompt }), LUNA).prompt).toEqual(prompt);
  });

  it('openai: files in tool results move to a user message after them', () => {
    const image = { type: 'file', mediaType: 'image/png', data: { type: 'data', data: 'AAAA' } };
    const result = (id: string, output: unknown) => ({ type: 'tool-result', toolCallId: id, toolName: 'read_file', output });
    const tool = {
      role: 'tool',
      content: [result('c1', { type: 'content', value: [{ type: 'text', text: 'a photo' }, image] }), result('c2', { type: 'json', value: 1 }), result('c3', { type: 'content', value: [image] })],
    };
    const out = adaptCall(call({ prompt: [tool] }), OPENAI).prompt;
    expect(out).toEqual([
      { role: 'tool', content: [result('c1', { type: 'text', value: 'a photo' }), result('c2', { type: 'json', value: 1 }), result('c3', { type: 'text', value: '(see the attached file)' })] },
      { role: 'user', content: [{ type: 'text', text: '[Attached to the read_file result c1]' }, image, { type: 'text', text: '[Attached to the read_file result c3]' }, image] },
    ]);
    expect(adaptCall(call({ prompt: [tool] }), LUNA).prompt).toEqual([tool]);
  });

  it('marks only the last part of the last message (a tool message after parallel calls stays at one breakpoint)', () => {
    const results = [1, 2, 3, 4, 5].map((n) => ({ type: 'tool-result', toolCallId: `c${n}`, toolName: 't', output: { type: 'text', value: 'ok' } }));
    const prompt = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: [{ type: 'text', text: 'a' }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: '' }, { type: 'tool-call', toolCallId: 'c1', toolName: 't', input: {} }] },
      { role: 'tool', content: results },
    ];
    const out = adaptCall({ prompt, providerOptions: modelOptions({}) } as any, HC_CLAUDE);
    expect(breakpoints(out.prompt)).toBe(2);
    expect((out.prompt[3] as any).providerOptions).toBeUndefined();
    expect((out.prompt[3] as any).content.map((p: any) => !!p.providerOptions?.anthropic?.cacheControl)).toEqual([false, false, false, false, true]);
  });

  it("Claude: rewrites another model's tool call ids, the same way in calls and results", () => {
    const prompt = [
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'functions.x:0', toolName: 'x', input: {} }, { type: 'tool-call', toolCallId: 'toolu_1-a', toolName: 'x', input: {} }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'functions.x:0', toolName: 'x', output: { type: 'text', value: '' } }, { type: 'tool-result', toolCallId: 'toolu_1-a', toolName: 'x', output: { type: 'text', value: '' } }] },
    ] as any;
    const ids = (claude: boolean, api: 'anthropic' | 'openai' = 'anthropic') => (adaptCall({ prompt } as any, { api, claude, reasoning: true }).prompt as any[]).map((m) => m.content.map((p: any) => p.toolCallId));
    expect(ids(true)).toEqual([['functions_x_0', 'toolu_1-a'], ['functions_x_0', 'toolu_1-a']]);
    expect(ids(true, 'openai')).toEqual(ids(true));
    expect(ids(false)[0]).toEqual(['functions.x:0', 'toolu_1-a']);
  });

  it('never marks a thinking block', () => {
    const out = adaptCall({ prompt: [{ role: 'assistant', content: [{ type: 'text', text: 'x' }, { type: 'reasoning', text: '' }] }] } as any, ANTHROPIC);
    expect((out.prompt[0] as any).content.map((p: any) => !!p.providerOptions?.anthropic?.cacheControl)).toEqual([true, false]);
  });
});
