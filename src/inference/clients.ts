/** The AI SDK client for a model from the models file. */
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createOpenRouter, type LanguageModelV4 } from '@openrouter/ai-sdk-provider';
import { adaptCall, OPENAI_OPTIONS_KEY } from './adapt.js';
import type { ModelDef } from './config.js';
import { watchedFetch } from './liveness.js';

/** For endpoints without a key: left out, two of the clients would send ANTHROPIC_API_KEY / OPENROUTER_API_KEY to any URL. */
const NO_KEY = 'none';

function rawClient(m: ModelDef): LanguageModelV4 {
  const { api, url, apiKey } = m.endpoint;
  if (api === 'anthropic') return createAnthropic({ baseURL: url, apiKey: apiKey ?? NO_KEY, fetch: watchedFetch })(m.id);
  if (api === 'openrouter') return createOpenRouter({ baseURL: url, apiKey: apiKey ?? NO_KEY, fetch: watchedFetch })(m.id);
  return createOpenAICompatible({
    name: OPENAI_OPTIONS_KEY,
    baseURL: url,
    fetch: watchedFetch,
    ...(apiKey ? { apiKey } : {}),
    includeUsage: true,
    supportsStructuredOutputs: true,
    ...(new URL(url).hostname === 'api.openai.com' ? { transformRequestBody: forOpenAI } : {}),
  })(m.id);
}

/** OpenAI itself renamed `max_tokens`, and its reasoning models reject sampling parameters. Compatible servers do neither. */
export function forOpenAI(body: Record<string, any>): Record<string, any> {
  const { max_tokens, temperature, top_p, ...rest } = body;
  const reasons = rest.reasoning_effort != null && rest.reasoning_effort !== 'none';
  return {
    ...rest,
    ...(max_tokens !== undefined ? { max_completion_tokens: max_tokens } : {}),
    ...(reasons ? {} : { ...(temperature !== undefined ? { temperature } : {}), ...(top_p !== undefined ? { top_p } : {}) }),
  };
}

/** A model whose calls go through adaptCall. */
export function adapted(model: LanguageModelV4, dialect: Parameters<typeof adaptCall>[1]): LanguageModelV4 {
  return {
    specificationVersion: 'v4',
    provider: model.provider,
    modelId: model.modelId,
    supportedUrls: model.supportedUrls,
    doGenerate: (options) => model.doGenerate(adaptCall(options, dialect)),
    doStream: (options) => model.doStream(adaptCall(options, dialect)),
  };
}

export function clientFor(m: ModelDef): LanguageModelV4 {
  return adapted(rawClient(m), { api: m.endpoint.api, claude: m.claude, reasoning: m.reasoning });
}
