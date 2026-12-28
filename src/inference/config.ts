/**
 * The models file (docs/models.md): which model each slot uses, and what it falls back through. One per deployment, at
 * MODELS_FILE (default `models.json`), re-read when it changes. Without one, `models.example.json` applies. A broken
 * file stops the worker from starting; if it breaks later, the last good version stays in use.
 */
import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { env } from '../config.js';
import { log } from '../log.js';

/** What a model is used for. */
export const SLOTS = ['front', 'child', 'sandbox', 'yesno', 'files', 'background'] as const;
export type SlotName = (typeof SLOTS)[number];

/**
 * Endpoint families: Anthropic Messages, OpenAI (Responses on api.openai.com, Chat Completions elsewhere),
 * or Chat Completions with OpenRouter's extras (signed reasoning, prompt cache markers), which Hack Club AI has too.
 */
export const APIS = ['anthropic', 'openai', 'openrouter'] as const;
export type Api = (typeof APIS)[number];

export const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high'] as const;
export type Effort = (typeof EFFORTS)[number];

/** How long a model may be silent before the next one gets a try (chain.ts). */
export const DEFAULT_TIMEOUT_SEC = 90;

const ModelsFile = z.strictObject({
  endpoints: z.record(
    z.string(),
    z.strictObject({
      api: z.enum(APIS),
      /** Base URL, without `/messages`, `/responses` or `/chat/completions`. */
      url: z.url({ protocol: /^https?$/ }).refine((u) => !/[?#]/.test(u), 'must not have a query string: paths are added to its end'),
      /** Name of the environment variable with the API key. Left out: the endpoint needs no key. */
      keyEnv: z.string().min(1).optional(),
    }),
  ),
  models: z.record(
    z.string(),
    z.strictObject({
      endpoint: z.string(),
      /** The model id this endpoint uses. */
      id: z.string().min(1),
      /** Name for people; default: worked out from the id. */
      name: z.string().min(1).optional(),
      /** Say so in the reply footer when this model answered instead of the slot's first one. */
      fallbackFooter: z.boolean().default(false),
      /** Send the request the way Claude needs it; default: worked out from the id. */
      claude: z.boolean().optional(),
      /** false: never send a reasoning effort (models that reject the setting). */
      reasoning: z.boolean().default(true),
      timeoutSec: z.number().positive().max(3600).default(DEFAULT_TIMEOUT_SEC),
    }),
  ),
  slots: z.strictObject(
    Object.fromEntries(SLOTS.map((s) => [s, z.strictObject({ models: z.array(z.string()).min(1), effort: z.enum(EFFORTS).optional() })])) as Record<
      SlotName,
      z.ZodObject<{ models: z.ZodArray<z.ZodString>; effort: z.ZodOptional<z.ZodEnum<{ [E in Effort]: E }>> }, z.core.$strict>
    >,
  ),
});

/** A model as a slot uses it, with its endpoint filled in. */
export interface ModelDef {
  /** Its key in the file. */
  key: string;
  id: string;
  name: string;
  fallbackFooter: boolean;
  claude: boolean;
  reasoning: boolean;
  timeoutMs: number;
  endpoint: { name: string; api: Api; url: string; keyEnv?: string; apiKey?: string };
}

export interface SlotDef {
  slot: SlotName;
  /** In order of preference; never empty. Models whose endpoint has no key set are left out. */
  models: [ModelDef, ...ModelDef[]];
  effort?: Effort;
}

export interface ModelsConfig {
  slots: Record<SlotName, SlotDef>;
  /** Environment variables a used endpoint needs that aren't set: its models are skipped. */
  missingKeys: string[];
}

export class ModelsFileError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join('\n'));
    this.name = 'ModelsFileError';
  }
}

/** 'claude-haiku-5-5' / 'anthropic/claude-haiku-5.5' → true. */
export function isClaude(modelId: string): boolean {
  return /(?:^|[/.])claude-/.test(modelId);
}

/** Name for people: 'claude-haiku-5-5' → 'Claude Haiku 5.5', 'openai/gpt-6-luna' → 'GPT-6 Luna'; else the bare id. */
export function modelDisplayName(modelId: string): string {
  const bare = modelId.replace(/^[^/]+\//, '');
  const claude = /^claude-([a-z]+)-(\d+)(?:[-.](\d+))?$/.exec(bare);
  if (claude) return `Claude ${claude[1]![0]!.toUpperCase()}${claude[1]!.slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ''}`;
  const gpt = /^gpt-([\d.]+)-([a-z]+)$/.exec(bare);
  if (gpt) return `GPT-${gpt[1]} ${gpt[2]![0]!.toUpperCase()}${gpt[2]!.slice(1)}`;
  return bare;
}

/** The file's contents (already JSON-parsed) → the slots, ready to use. Throws ModelsFileError listing every problem. */
export function parseModelsFile(raw: unknown, vars: Record<string, string | undefined> = process.env): ModelsConfig {
  const parsed = ModelsFile.safeParse(raw);
  if (!parsed.success) throw new ModelsFileError(parsed.error.issues.map((i) => `${i.path.join('.') || 'file'}: ${i.message}`));
  const file = parsed.data;
  const own = <T>(o: Record<string, T>, k: string): T | undefined => (Object.hasOwn(o, k) ? o[k] : undefined);
  const problems: string[] = [];
  for (const [key, m] of Object.entries(file.models)) if (!own(file.endpoints, m.endpoint)) problems.push(`models.${key}.endpoint: no endpoint called "${m.endpoint}"`);
  for (const slot of SLOTS) {
    const seen = new Set<string>();
    file.slots[slot].models.forEach((key, i) => {
      if (!own(file.models, key)) problems.push(`slots.${slot}.models.${i}: no model called "${key}"`);
      if (seen.has(key)) problems.push(`slots.${slot}.models.${i}: "${key}" is listed twice`);
      seen.add(key);
    });
  }
  if (problems.length) throw new ModelsFileError(problems);

  const missing = new Set<string>();
  const slots = {} as Record<SlotName, SlotDef>;
  for (const slot of SLOTS) {
    const { models: keys, effort } = file.slots[slot];
    const slotMissing = new Set<string>();
    const models = keys.flatMap((key): ModelDef[] => {
      const m = file.models[key]!;
      const e = file.endpoints[m.endpoint]!;
      const apiKey = e.keyEnv ? vars[e.keyEnv] : undefined;
      if (e.keyEnv && !apiKey) {
        slotMissing.add(e.keyEnv);
        return [];
      }
      return [
        {
          key,
          id: m.id,
          name: m.name ?? modelDisplayName(m.id),
          fallbackFooter: m.fallbackFooter,
          claude: m.claude ?? isClaude(m.id),
          reasoning: m.reasoning,
          timeoutMs: m.timeoutSec * 1000,
          endpoint: { name: m.endpoint, api: e.api, url: e.url.replace(/\/+$/, ''), ...(e.keyEnv ? { keyEnv: e.keyEnv } : {}), ...(apiKey ? { apiKey } : {}) },
        },
      ];
    });
    for (const k of slotMissing) missing.add(k);
    if (models.length) slots[slot] = { slot, models: models as [ModelDef, ...ModelDef[]], ...(effort ? { effort } : {}) };
    else problems.push(`slots.${slot}: none of its models can be used, set ${[...slotMissing].join(' or ')}`);
  }
  if (problems.length) throw new ModelsFileError(problems);
  return { slots, missingKeys: [...missing] };
}

const DEFAULT_FILE = resolve(dirname(fileURLToPath(import.meta.url)), '../../models.example.json');
const CHECK_EVERY_MS = 5000;

let loaded: { path: string; stamp: string | null; checkedAt: number; config: ModelsConfig } | undefined;

/** Changes whenever the file does; null: no file. An unreadable path isn't "no file": reading it reports the problem. */
function fileStamp(path: string): string | null {
  try {
    const s = statSync(path, { throwIfNoEntry: false });
    return s ? `${s.mtimeMs}:${s.size}:${s.ino}` : null;
  } catch (err) {
    return `error:${(err as NodeJS.ErrnoException).code}`;
  }
}

function read(path: string, stamp: string | null): ModelsConfig {
  if (stamp === null && env.MODELS_FILE) throw new ModelsFileError([`MODELS_FILE is set to ${path}, but there is no such file`]);
  const from = stamp === null ? DEFAULT_FILE : path;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(from, 'utf8'));
  } catch (err) {
    throw new ModelsFileError([`can't read ${from} as JSON: ${(err as Error).message}`]);
  }
  const config = parseModelsFile(raw);
  log.info(
    { file: from, slots: Object.fromEntries(Object.values(config.slots).map((s) => [s.slot, s.models.map((m) => `${m.endpoint.name}:${m.id}`)])) },
    'models file loaded',
  );
  if (config.missingKeys.length) log.warn({ file: from, unset: config.missingKeys }, 'models on endpoints without a key are skipped');
  return config;
}

/** The current models (the file is checked for changes at most every few seconds). Throws only if none ever loaded. */
export function modelsConfig(): ModelsConfig {
  const path = resolve(process.cwd(), env.MODELS_FILE ?? 'models.json');
  const now = Date.now();
  const last = loaded?.path === path ? loaded : undefined;
  if (last && now - last.checkedAt < CHECK_EVERY_MS) return last.config;
  const stamp = fileStamp(path);
  if (last && last.stamp === stamp) {
    last.checkedAt = now;
    return last.config;
  }
  let config: ModelsConfig;
  try {
    // A file that disappears while running is more likely half-way through being replaced than meant.
    if (last && stamp === null) throw new ModelsFileError([`${path} is gone`]);
    config = read(path, stamp);
  } catch (err) {
    if (!last) throw err;
    log.error({ file: path, problems: err instanceof ModelsFileError ? err.problems : [String(err)] }, 'models file is broken, keeping the last good version');
    config = last.config;
  }
  loaded = { path, stamp, checkedAt: now, config };
  return config;
}

/** Tests: forget the loaded file. */
export function resetModelsConfig(): void {
  loaded = undefined;
}
