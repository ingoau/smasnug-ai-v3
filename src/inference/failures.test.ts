import '../tools/test-env.js';
import { describe, expect, it, vi } from 'vitest';
import {
  classifyModelError,
  classifyProviderError,
  classifyProviderFailure,
  errorStatus,
  errorText,
  ModelTimeout,
  nextUtcMidnight,
  ProviderCooldown,
} from './failures.js';
import { log } from '../log.js';

const now = Date.parse('2026-10-07T21:30:00Z');
const midnight = Date.parse('2026-10-08T00:00:00Z');
const HC_BUDGET_MSG = 'Request would exceed the OpenRouter top-up wait spending limit for today';
const httpError = (statusCode: number, message = `HTTP ${statusCode}`) => Object.assign(new Error(message), { statusCode });

describe('classifyProviderFailure', () => {
  it('402 and spending-limit 429s are budget: skip the endpoint until UTC midnight', () => {
    expect(nextUtcMidnight(now)).toBe(midnight);
    expect(classifyProviderFailure({ status: 402 }, now)).toMatchObject({ kind: 'budget', scope: 'endpoint', until: midnight });
    expect(classifyProviderFailure({ status: 429, text: HC_BUDGET_MSG, retryAfterSec: 5 }, now)).toMatchObject({ kind: 'budget', scope: 'endpoint', until: midnight });
    for (const text of ['Insufficient credits', 'daily budget exceeded', 'key spending_limit reached', 'please top up']) {
      expect(classifyProviderFailure({ status: 429, text }, now).kind).toBe('budget');
    }
    for (const text of ['Your credit balance is too low to access the Anthropic API.', 'You have reached your specified API usage limits. You will regain access on 2026-11-01.']) {
      expect(classifyProviderFailure({ status: 400, text }, now).kind).toBe('budget');
    }
    // A status-less stream error that says so, too; a 5xx never is.
    expect(classifyProviderFailure({ text: HC_BUDGET_MSG }, now).kind).toBe('budget');
    expect(classifyProviderFailure({ status: 403, text: 'Key limit exceeded (daily limit)' }, now)).toMatchObject({ kind: 'budget', scope: 'endpoint' });
    expect(classifyProviderFailure({ status: 429, text: '{"error":{"code":"insufficient_quota"}}' }, now).kind).toBe('budget');
    expect(classifyProviderFailure({ status: 503, text: HC_BUDGET_MSG }, now).kind).toBe('other');
  });

  it('other 429s are short rate-limit cooldowns, for that model only', () => {
    for (const text of ['Rate limit exceeded', 'Too many requests', 'quota exceeded for requests per minute', '']) {
      expect(classifyProviderFailure({ status: 429, text }, now)).toMatchObject({ kind: 'rate_limit', scope: 'model', until: now + 60_000 });
    }
    expect(classifyProviderFailure({ status: 429, retryAfterSec: 7 }, now).until).toBe(now + 7_000);
  });

  it('a refused key skips the endpoint, a 403 only the model; anything else has no cooldown', () => {
    expect(classifyProviderFailure({ status: 401 }, now)).toMatchObject({ kind: 'auth', scope: 'endpoint', until: now + 600_000 });
    expect(classifyProviderFailure({ status: 403 }, now)).toMatchObject({ kind: 'auth', scope: 'model', until: now + 600_000 });
    expect(classifyProviderFailure({ status: 500 }, now)).toMatchObject({ kind: 'other', until: now });
    expect(classifyProviderFailure({}, now)).toMatchObject({ kind: 'other', until: now });
  });

  it('reads status and text from APICallErrors and OpenRouter error objects', () => {
    const budget429 = Object.assign(httpError(429, HC_BUDGET_MSG), { data: { error: { code: 429, message: HC_BUDGET_MSG } } });
    expect(errorStatus(budget429)).toBe(429);
    expect(errorStatus({ code: 429, message: 'x' })).toBe(429);
    expect(errorStatus({ code: 'rate_limited' })).toBeUndefined();
    // The message may only be in the body (e.g. an empty statusText message).
    const bodyOnly = Object.assign(httpError(429, 'Too Many Requests'), { responseBody: `{"error":{"message":"${HC_BUDGET_MSG}"}}` });
    expect(errorText(bodyOnly)).toContain('spending limit');
    expect(classifyProviderError(bodyOnly, now)).toMatchObject({ kind: 'budget', until: midnight });
    expect(classifyProviderError({ data: { error: { code: 429, message: 'Provider returned error', metadata: { raw: HC_BUDGET_MSG } } } }, now).kind).toBe('budget');
    const retry = Object.assign(httpError(429, 'Rate limit exceeded'), { responseHeaders: { 'retry-after': '3' } });
    expect(classifyProviderError(retry, now)).toMatchObject({ kind: 'rate_limit', until: now + 3_000 });
    expect(classifyProviderError(null, now).kind).toBe('other');
    // OpenRouter: an error as the body of an HTTP 200.
    const in200 = Object.assign(httpError(200, 'Insufficient credits'), { data: { code: 402, message: 'Insufficient credits' } });
    expect(errorStatus(in200)).toBe(402);
    expect(classifyProviderError(in200, now).kind).toBe('budget');
  });

  it("a rejected thinking budget isn't a spent one", () => {
    for (const text of ['Budget 0 is invalid. This model only works in thinking mode.', 'The thinking budget is too small']) {
      expect(classifyProviderFailure({ status: 400, text }, now).kind).toBe('other');
    }
  });
});

describe('classifyModelError', () => {
  it('knows an endpoint without the model, and a model that hangs', () => {
    expect(classifyModelError(httpError(404, 'not found'), now)).toMatchObject({ kind: 'unknown_model', scope: 'model', until: now + 600_000 });
    for (const text of ['openai/gpt-7 is not a valid model ID', 'The model `x` does not exist', 'model "x" not found, try pulling it first']) {
      expect(classifyModelError(httpError(400, text), now).kind).toBe('unknown_model');
    }
    expect(classifyModelError(httpError(400, 'max_tokens is too large'), now).kind).toBe('other');
    // About this request, not the model.
    expect(classifyModelError(httpError(404, 'No endpoints found that support image input'), now).kind).toBe('other');
    expect(classifyModelError(httpError(429), now).kind).toBe('rate_limit');
    expect(classifyModelError(new ModelTimeout('m', 90_000), now)).toMatchObject({ kind: 'timeout', scope: 'model', until: now + 60_000 });
  });
});

describe('ProviderCooldown', () => {
  it('only extends, and logs a budget skip once per window', () => {
    const c = new ProviderCooldown('test');
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined as any);
    try {
      const budget = classifyProviderFailure({ status: 429, text: HC_BUDGET_MSG }, now);
      c.note(budget, {}, now);
      c.note(budget, {}, now);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toMatchObject({ reason: expect.stringMatching(/spending limit/), skipUntil: '2026-10-08T00:00:00.000Z' });
      c.note(classifyProviderFailure({ status: 429 }, now), {}, now);
      expect(c.skipUntil).toBe(midnight);
      expect(c.active(midnight - 1)).toBe(true);
      expect(c.active(midnight)).toBe(false);
      c.reset();
      expect(c.active(now)).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('logs an unknown model as an error: it stays broken until the file is fixed', () => {
    const error = vi.spyOn(log, 'error').mockImplementation(() => undefined as any);
    try {
      new ProviderCooldown('test').note(classifyModelError(httpError(404), now), {}, now);
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
    }
  });
});
