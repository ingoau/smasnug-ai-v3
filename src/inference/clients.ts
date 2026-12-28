/** The AI SDK client for a model from the models file. */
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createOpenRouter, type LanguageModelV4 } from '@openrouter/ai-sdk-provider';
import { adaptCall, type Dialect, OPENAI_OPTIONS_KEY } from './adapt.js';
import type { ModelDef } from './config.js';
import { watchedFetch } from './liveness.js';

/** For endpoints without a key: left out, two of the clients would send ANTHROPIC_API_KEY / OPENROUTER_API_KEY to any URL. */
const NO_KEY = 'none';

function rawClient(m: ModelDef, api: Dialect['api']): LanguageModelV4 {
  const { url, apiKey } = m.endpoint;
  if (api === 'responses') return createOpenAI({ baseURL: url, apiKey: apiKey ?? NO_KEY, fetch: watchedFetch }).responses(m.id);
  if (api === 'anthropic') return createAnthropic({ baseURL: url, apiKey: apiKey ?? NO_KEY, fetch: watchedFetch })(m.id);
  if (api === 'openrouter') return createOpenRouter({ baseURL: url, apiKey: apiKey ?? NO_KEY, fetch: watchedFetch })(m.id);
  return createOpenAICompatible({
    name: OPENAI_OPTIONS_KEY,
    baseURL: url,
    fetch: watchedFetch,
    ...(apiKey ? { apiKey } : {}),
    includeUsage: true,
    supportsStructuredOutputs: true,
  })(m.id);
}

/** A model whose calls go through adaptCall. */
export function adapted(model: LanguageModelV4, dialect: Dialect): LanguageModelV4 {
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
  // Direct OpenAI needs Responses for reasoning with tools. Compatible servers still speak Chat Completions.
  const api = m.endpoint.api === 'openai' && new URL(m.endpoint.url).hostname === 'api.openai.com' ? 'responses' : m.endpoint.api;
  return adapted(rawClient(m, api), { api, claude: m.claude, reasoning: m.reasoning });
}
