/** Why a provider call failed, and how long to leave the provider (or just that model) alone because of it. */
import { log } from '../log.js';

/**
 * Hack Club AI's daily budget ($3/day per user, resets at UTC midnight) runs out with a 402, or with a 429 whose
 * message says the request "would exceed the OpenRouter top-up wait spending limit". The Anthropic API says so with a 400
 * ("Your credit balance is too low…", or a console spend limit: "…reached your specified API usage limits…"), OpenRouter with a
 * 403 for a key's own limit ("Key limit exceeded"), OpenAI with a 429 (`insufficient_quota`). Matched on the error text so a
 * budget 429 isn't treated as an ordinary rate limit. Kept specific: no bare "limit" / "rate limit" / "quota", and not a
 * thinking budget the model rejects ("Budget 0 is invalid").
 */
export const BUDGET_EXHAUSTED_RE =
  /spending[ _-]limit|top[ -]?up|(?<!thinking |reasoning )\bbudget\b(?! -?\d)|insufficient[ _](?:credits?|balance|funds)|out of credits?|credits? (?:exhausted|depleted)|credit balance is too low|reached your specified API usage limits|key limit exceeded|insufficient_quota/i;

/** An endpoint saying it doesn't have the model (OpenAI-style APIs also do this with a 400). */
const UNKNOWN_MODEL_RE = /not a valid model|(?:unknown|no such|invalid) model|\bmodel\b.{0,120}(?:not found|does not exist|doesn't exist)/i;

/** OpenRouter's 404 for one request the model can't take (an image, a parameter): the model itself is there. */
const UNSUPPORTED_REQUEST_RE = /no endpoints found that (?:support|can handle)/i;

export type ProviderFailureKind = 'budget' | 'rate_limit' | 'auth' | 'unknown_model' | 'timeout' | 'other';

export interface ProviderFailure {
  kind: ProviderFailureKind;
  /** What to skip: everything on the endpoint (they share the key), or only the model that failed. */
  scope: 'endpoint' | 'model';
  /** Skip it until this time (ms); `now` (no cooldown) for 'other'. */
  until: number;
  reason: string;
}

/** Start of the next UTC day (when Hack Club's daily budget resets). */
export function nextUtcMidnight(now: number): number {
  const d = new Date(now);
  d.setUTCHours(24, 0, 0, 0);
  return d.getTime();
}

/**
 * Classifies a failed provider call from its HTTP status (if any), its error text and Retry-After:
 *  - budget: 402, or a 4xx / status-less error whose text matches BUDGET_EXHAUSTED_RE → endpoint, until UTC midnight;
 *  - rate_limit: any other 429 → model, Retry-After seconds, else 60 s;
 *  - auth: 401 → endpoint, 403 (can be about one model, or a moderated input) → model; 10 min;
 *  - other: no cooldown.
 */
export function classifyProviderFailure(f: { status?: number; text?: string; retryAfterSec?: number }, now = Date.now()): ProviderFailure {
  const { status, text = '' } = f;
  if (status === 402) return { kind: 'budget', scope: 'endpoint', until: nextUtcMidnight(now), reason: 'HTTP 402 (daily budget spent)' };
  if ((status === undefined || (status >= 400 && status < 500)) && BUDGET_EXHAUSTED_RE.test(text)) {
    return { kind: 'budget', scope: 'endpoint', until: nextUtcMidnight(now), reason: `${status ? `HTTP ${status}` : 'error'} mentions a spending limit (daily budget spent)` };
  }
  if (status === 429) {
    const s = f.retryAfterSec;
    return { kind: 'rate_limit', scope: 'model', until: now + (s !== undefined && Number.isFinite(s) && s > 0 ? s * 1000 : 60_000), reason: 'HTTP 429 (rate limited)' };
  }
  if (status === 401 || status === 403) return { kind: 'auth', scope: status === 401 ? 'endpoint' : 'model', until: now + 10 * 60_000, reason: `HTTP ${status} (refused)` };
  return { kind: 'other', scope: 'model', until: now, reason: status ? `HTTP ${status}` : 'error' };
}

/**
 * HTTP status of an AI SDK APICallError, or the numeric `code` of an OpenRouter error object / stream error part. An
 * error in the body of an HTTP 200 counts as what the body says (`data` is the error object then).
 */
export function errorStatus(err: unknown): number | undefined {
  const e = err as { statusCode?: unknown; status?: unknown; code?: unknown; data?: { code?: unknown; error?: { code?: unknown } } } | null;
  for (const v of [e?.statusCode, e?.status, e?.data?.error?.code, e?.data?.code, e?.code]) if (typeof v === 'number' && v >= 400) return v;
  return undefined;
}

/**
 * Everything an error says about itself, joined for matching: `message`, the parsed body's `error.message` /
 * `error.metadata.raw` (APICallError `data`), the raw `responseBody`, and a nested `error` / `metadata.raw` (OpenRouter
 * error objects in stream error parts).
 */
export function errorText(err: unknown): string {
  if (typeof err === 'string') return err;
  const e = err as {
    message?: unknown;
    responseBody?: unknown;
    data?: { error?: { message?: unknown; metadata?: { raw?: unknown } } };
    error?: { message?: unknown } | string;
    metadata?: { raw?: unknown };
  } | null;
  const parts = [
    e?.message,
    e?.data?.error?.message,
    e?.data?.error?.metadata?.raw,
    e?.metadata?.raw,
    e?.responseBody,
    typeof e?.error === 'string' ? e.error : e?.error?.message,
  ];
  const out: string[] = [];
  for (const p of parts) if (typeof p === 'string' && p && !out.some((o) => o.includes(p))) out.push(p);
  return out.join(' | ');
}

/** `Retry-After` (seconds) from an APICallError's response headers. */
function retryAfterOf(err: unknown): number | undefined {
  const v = Number((err as { responseHeaders?: Record<string, string> } | null)?.responseHeaders?.['retry-after']);
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

export function classifyProviderError(err: unknown, now = Date.now()): ProviderFailure {
  return classifyProviderFailure({ status: errorStatus(err), text: errorText(err), retryAfterSec: retryAfterOf(err) }, now);
}

/** A model that produced nothing for its time limit (chain.ts). */
export class ModelTimeout extends Error {
  constructor(model: string, ms: number) {
    super(`${model}: no output for ${Math.round(ms / 1000)}s`);
    this.name = 'ModelTimeout';
  }
}

/** classifyProviderError for a chat model call: also knows a timeout and an endpoint that doesn't have the model. */
export function classifyModelError(err: unknown, now = Date.now()): ProviderFailure {
  if (err instanceof ModelTimeout) return { kind: 'timeout', scope: 'model', until: now + 60_000, reason: err.message };
  const f = classifyProviderError(err, now);
  if (f.kind !== 'other') return f;
  const status = errorStatus(err);
  const text = errorText(err);
  if ((status === 404 && !UNSUPPORTED_REQUEST_RE.test(text)) || (status === 400 && UNKNOWN_MODEL_RE.test(text))) {
    return { kind: 'unknown_model', scope: 'model', until: now + 10 * 60_000, reason: `HTTP ${status} (the endpoint doesn't have this model)` };
  }
  return f;
}

/**
 * When to skip a provider or model. A cooldown only ever extends (a late rate-limit 429 can't shorten a budget skip),
 * and a budget skip is logged once per window rather than on every in-flight call that hits it.
 */
export class ProviderCooldown {
  private until = 0;
  private budgetLoggedUntil = 0;
  constructor(readonly provider: string) {}

  active(now = Date.now()): boolean {
    return now < this.until;
  }

  /** When the current cooldown ends (0 if none was ever set). */
  get skipUntil(): number {
    return this.until;
  }

  /** Records a classified failure and logs it (budget: once per window). */
  note(f: ProviderFailure, fields: Record<string, unknown> = {}, now = Date.now()): ProviderFailure {
    this.until = Math.max(this.until, f.until);
    if (f.kind === 'budget') {
      if (this.budgetLoggedUntil === f.until) return f;
      this.budgetLoggedUntil = f.until;
      log.warn(
        { provider: this.provider, ...fields, reason: f.reason, skipUntil: new Date(f.until).toISOString() },
        `${this.provider}: daily budget exhausted, skipping it until UTC midnight`,
      );
    } else {
      const details = { provider: this.provider, ...fields, kind: f.kind, reason: f.reason, cooldownMs: Math.max(0, this.until - now) };
      // Not an outage: the configuration is wrong, and it stays broken until someone fixes it.
      if (f.kind === 'unknown_model') log.error(details, `${this.provider}: unknown model, check its id in the models file`);
      else log.warn(details, `${this.provider} failed, falling back`);
    }
    return f;
  }

  reset(): void {
    this.until = 0;
    this.budgetLoggedUntil = 0;
  }
}
