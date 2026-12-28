/**
 * Chat models. Call sites ask for a slot (`slotModel('front')`), never for a model: which models it uses, on which
 * endpoints and in what order is the models file's business (config.ts, docs/models.md). The Jev gate and web search have
 * their own providers (src/pipeline/gate.ts, src/tools/web-search.ts).
 */
import type { LanguageModelV4 } from '@openrouter/ai-sdk-provider';
import { modelOptions, type ModelSettings } from './adapt.js';
import { ModelChain, type Candidate } from './chain.js';
import { clientFor } from './clients.js';
import { modelsConfig, type ModelDef, type SlotName } from './config.js';
import { ProviderCooldown } from './failures.js';

export { modelsConfig, ModelsFileError, type Effort, type SlotName } from './config.js';
export type { ModelSettings } from './adapt.js';

/** Cooldowns outlive a chain: one worker's calls all learn from each other. Keyed by what they are about, not by names in the file. */
const cooldowns = new Map<string, ProviderCooldown>();

function cooldown(key: string, label: string): ProviderCooldown {
  let c = cooldowns.get(key);
  if (!c) cooldowns.set(key, (c = new ProviderCooldown(label)));
  return c;
}

/** Test hook. */
export function resetProviderCooldowns(): void {
  cooldowns.clear();
}

interface SlotCandidate extends Candidate {
  def: ModelDef;
}

function candidate(def: ModelDef): SlotCandidate {
  const endpoint = `${def.endpoint.url} ${def.endpoint.keyEnv ?? ''}`;
  return {
    def,
    model: clientFor(def),
    cooldowns: { endpoint: cooldown(endpoint, def.endpoint.name), model: cooldown(`${endpoint} ${def.id}`, `${def.endpoint.name}:${def.id}`) },
    timeoutMs: def.timeoutMs,
  };
}

export interface SlotModel {
  /** For generateText / streamText. Falls back through the slot's list, and stays on the model that answered. */
  readonly model: LanguageModelV4;
  /** `providerOptions` for the call: the slot's effort, unless the job needs its own. */
  options(s?: ModelSettings): ReturnType<typeof modelOptions>;
  /** Id of the slot's first model. */
  readonly id: string;
  /** Id of the model that answered the latest call (before one: the slot's first model). */
  readonly servedId: string;
  /** Name to show in the reply footer when a stand-in answered (`fallbackFooter` models only); null: nothing to say. */
  readonly fallbackName: string | null;
}

/**
 * A slot's models, ready to call. Make one per job: an agent run keeps its own for all its steps, so it doesn't switch
 * models half-way unless it has to, and a change to the models file only affects new runs. A job that aborts its (not
 * streamed) call after some time passes that as `limitMs`, so a model that hangs leaves time for the next one.
 */
export function slotModel(name: SlotName, o: { limitMs?: number } = {}): SlotModel {
  const slot = modelsConfig().slots[name];
  const [first, ...rest] = slot.models;
  const chain = new ModelChain<SlotCandidate>([candidate(first), ...rest.map(candidate)], o.limitMs);
  return {
    model: chain,
    options: (s = {}) => modelOptions({ ...(slot.effort ? { effort: slot.effort } : {}), ...s }),
    id: first.id,
    get servedId() {
      return chain.current.def.id;
    },
    get fallbackName() {
      const { fallbackFooter, name } = chain.current.def;
      return fallbackFooter && name !== first.name ? name : null;
    },
  };
}

/** A slot's first model and the different ones that stand in for it, for people and records. */
export function slotInfo(name: SlotName): { id: string; name: string; standIns: string[] } {
  const [first, ...rest] = modelsConfig().slots[name].models;
  return { id: first.id, name: first.name, standIns: [...new Set(rest.map((m) => m.name))].filter((n) => n !== first.name) };
}
