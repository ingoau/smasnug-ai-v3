/**
 * One call, any endpoint: call sites pass neutral settings (`SlotModel.options`), and adaptCall turns them into what
 * the endpoint's request format and the model expect.
 */
import type { LanguageModelV4 } from '@openrouter/ai-sdk-provider';
import type { Api, Effort } from './config.js';

export type CallOptions = Parameters<LanguageModelV4['doGenerate']>[0];

export interface ModelSettings {
  /** Reasoning effort; unset = the slot's. Claude never goes below `low` (thinking stays on). */
  effort?: Effort;
  /** Ask for parallel tool calls (true) or at most one per step (false); unset = provider default. */
  parallelToolCalls?: boolean;
}
export const SETTINGS_KEY = 'smasnug';

export function modelOptions(s: ModelSettings): { [SETTINGS_KEY]: Record<string, any> } {
  return { [SETTINGS_KEY]: { ...(s.effort ? { effort: s.effort } : {}), ...(s.parallelToolCalls !== undefined ? { parallelToolCalls: s.parallelToolCalls } : {}) } };
}

/** How to talk to a model: its endpoint's request format, whether it is a Claude model, whether it takes an effort. */
export interface Dialect {
  api: Api | 'responses';
  claude: boolean;
  reasoning: boolean;
}

/** Name the OpenAI-compatible provider is created with (clients.ts): its providerOptions key. */
export const OPENAI_OPTIONS_KEY = 'compat';

/** Claude's lowest effort is `low`: `none` / `minimal` (reasoning off on other models) map to it. */
export function claudeEffort(effort: Effort): 'low' | 'medium' | 'high' {
  return effort === 'none' || effort === 'minimal' ? 'low' : effort;
}

/** Thinking counts towards Claude's output limit: short caps (gate verdicts, titles) leave room for it. */
export const CLAUDE_MIN_OUTPUT_TOKENS = 4096;

const CACHE = { type: 'ephemeral' } as const;

/**
 * Translates neutral settings into the endpoint's provider options, and adapts the call for Claude:
 *  - effort ≥ low with adaptive thinking; sampling parameters dropped (Claude 5.5 rejects them);
 *  - `toolChoice: 'required'` → 'auto': a forced tool call skips thinking (Haiku) or is a 400 (Sonnet 5.5); the front
 *    agent's plain-text nudge (turn-end.ts) covers a step without a tool call;
 *  - prompt caching (not on plain `openai` endpoints, which have no marker for it): breakpoints on the system prompt
 *    (covers the tools before it) and the last message's last part, so each agent step reads the previous step's prefix
 *    from cache. Part-level on purpose: the OpenRouter provider copies a message-level one onto every tool result of a
 *    tool message (5+ breakpoints after parallel calls, over Anthropic's 4). It reads `anthropic.cacheControl` too;
 *  - tool call ids another model made up are rewritten to what Anthropic accepts;
 *  - Anthropic API: a replayed thinking block whose history changed is dropped instead of failing the request.
 */
export function adaptCall(options: CallOptions, d: Dialect): CallOptions {
  const { [SETTINGS_KEY]: neutral, ...rest } = (options.providerOptions ?? {}) as Record<string, any>;
  const s = (neutral ?? {}) as ModelSettings;
  const effort = d.reasoning && s.effort ? (d.claude ? claudeEffort(s.effort) : s.effort) : undefined;
  const providerOptions: Record<string, any> = { ...rest };
  if (d.api === 'anthropic') {
    providerOptions.anthropic = {
      ...(d.claude && d.reasoning ? { thinking: { type: 'adaptive', blockBinding: { prefixMismatchBehavior: 'drop_block' } } } : {}),
      ...(d.claude && effort ? { effort } : {}),
      ...(s.parallelToolCalls === false ? { disableParallelToolUse: true } : {}),
      ...rest.anthropic,
    };
  } else if (d.api === 'openrouter') {
    providerOptions.openrouter = {
      ...(effort ? { reasoning: { effort } } : {}),
      usage: { include: true },
      ...(s.parallelToolCalls !== undefined ? { parallel_tool_calls: s.parallelToolCalls } : {}),
      ...rest.openrouter,
    };
  } else if (d.api === 'responses') {
    providerOptions.openai = {
      // Replay history locally, including encrypted reasoning between tool calls.
      store: false,
      reasoningSummary: null,
      // Honour explicit reasoning even for fine-tunes and IDs outside the SDK's model catalog.
      ...(effort && effort !== 'none' ? { forceReasoning: true } : {}),
      ...(effort ? { reasoningEffort: effort } : {}),
      ...(s.parallelToolCalls !== undefined && options.tools?.length ? { parallelToolCalls: s.parallelToolCalls } : {}),
      ...rest.openai,
    };
  } else {
    providerOptions[OPENAI_OPTIONS_KEY] = {
      ...(effort ? { reasoningEffort: effort } : {}),
      // Only valid next to tools.
      ...(s.parallelToolCalls !== undefined && options.tools?.length ? { parallel_tool_calls: s.parallelToolCalls } : {}),
      ...rest[OPENAI_OPTIONS_KEY],
    };
  }
  const call: CallOptions = { ...options, providerOptions, ...(d.api === 'openai' ? { prompt: forPlainChat(options.prompt) } : {}) };
  // Responses rejects smaller limits, including the connector verifier's eight-token verdict.
  if (d.api === 'responses' && call.maxOutputTokens !== undefined && call.maxOutputTokens < 16) call.maxOutputTokens = 16;
  if (!d.claude) return call;

  const { temperature: _t, topP: _p, topK: _k, ...base } = call;
  const prompt = withClaudeToolIds(call.prompt);
  return {
    ...base,
    prompt: d.api === 'openai' ? prompt : withCacheBreakpoints(prompt),
    ...(options.maxOutputTokens !== undefined ? { maxOutputTokens: Math.max(options.maxOutputTokens, CLAUDE_MIN_OUTPUT_TOKENS) } : {}),
    ...(options.toolChoice?.type === 'required' ? { toolChoice: { type: 'auto' } } : {}),
  };
}

type Prompt = CallOptions['prompt'];

/** Anthropic rejects tool call ids with other characters, such as the `functions.name:0` some models use. */
function withClaudeToolIds(prompt: Prompt): Prompt {
  const fix = <T>(p: T): T => {
    const id = (p as { toolCallId?: unknown }).toolCallId;
    return typeof id === 'string' && /[^\w-]/.test(id) ? { ...p, toolCallId: id.replace(/[^\w-]/g, '_') } : p;
  };
  return prompt.map((m) => (m.role === 'assistant' || m.role === 'tool' ? ({ ...m, content: (m.content as unknown[]).map(fix) } as typeof m) : m));
}

function withCacheBreakpoints(prompt: Prompt): Prompt {
  const cache = <T extends { providerOptions?: Record<string, any> }>(x: T): T => ({ ...x, providerOptions: { ...x.providerOptions, anthropic: { ...x.providerOptions?.anthropic, cacheControl: CACHE } } });
  return prompt.map((m, i, all) => {
    if (m.role === 'system') return i === 0 ? cache(m) : m;
    if (i !== all.length - 1) return m;
    // Thinking blocks can't carry a breakpoint: the last other part does.
    const parts = m.content as { type: string; providerOptions?: Record<string, any> }[];
    const at = parts.findLastIndex((p) => p.type !== 'reasoning');
    return at < 0 ? m : ({ ...m, content: parts.map((p, j) => (j === at ? cache(p) : p)) } as typeof m);
  });
}

/**
 * What the OpenAI-compatible provider would otherwise send as is:
 *  - every reasoning part as `reasoning_content`, also one a model on another kind of endpoint wrote before a fallback
 *    (marked with that provider's metadata; the other two providers drop those themselves);
 *  - files in tool results as base64 text, as tool messages can't hold them in this format. They go into a user message
 *    right after the tool results.
 */
function forPlainChat(prompt: Prompt): Prompt {
  const out: Prompt = [];
  for (const m of prompt) {
    if (m.role === 'assistant') {
      const content = m.content.filter((p) => !(p.type === 'reasoning' && (p.providerOptions?.anthropic || p.providerOptions?.openrouter || p.providerOptions?.openai)));
      if (content.length || !m.content.length) out.push({ ...m, content });
    } else if (m.role === 'tool') {
      const files: Extract<Prompt[number], { role: 'user' }>['content'] = [];
      const content = m.content.map((r) => {
        if (r.type !== 'tool-result' || r.output.type !== 'content') return r;
        const attached = r.output.value.flatMap((p) => (p.type === 'file' ? [{ type: 'file' as const, data: p.data, mediaType: p.mediaType, ...(p.filename ? { filename: p.filename } : {}) }] : []));
        if (attached.length) files.push({ type: 'text', text: `[Attached to the ${r.toolName} result ${r.toolCallId}]` }, ...attached);
        const text = r.output.value.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');
        return { ...r, output: { type: 'text' as const, value: text || '(see the attached file)' } };
      });
      out.push({ ...m, content });
      if (files.length) out.push({ role: 'user', content: files });
    } else out.push(m);
  }
  return out;
}
