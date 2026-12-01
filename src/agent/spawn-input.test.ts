import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.OPENROUTER_KEY ||= 'test';
});
import { z } from 'zod';
import { normalizeSpawnInput } from './tools.js';

// spawn_subagent's input as prod models sent it (traces, Nov 2026): these used to fail schema validation.
const schema = z.preprocess(
  normalizeSpawnInput,
  z.object({ tasks: z.array(z.object({ title: z.string(), instructions: z.string(), seed_from: z.string().optional() })).min(1) }),
);

describe('normalizeSpawnInput', () => {
  it('wraps one task sent flat (no `tasks`)', () => {
    expect(schema.parse({ title: 'Find times', instructions: 'Find the event times.', sandbox: 'true' })).toEqual({ tasks: [{ title: 'Find times', instructions: 'Find the event times.' }] });
  });
  it('drops seed_from: null / ""', () => {
    expect(schema.parse({ tasks: [{ title: 'a', instructions: 'b', seed_from: null }, { title: 'c', instructions: 'd', seed_from: '' }, { title: 'e', instructions: 'f', seed_from: 'sa_1' }] })).toEqual({
      tasks: [{ title: 'a', instructions: 'b' }, { title: 'c', instructions: 'd' }, { title: 'e', instructions: 'f', seed_from: 'sa_1' }],
    });
  });
  it('leaves other input alone (the schema still reports it)', () => {
    expect(normalizeSpawnInput(null)).toBe(null);
    expect(normalizeSpawnInput({ title: 'only a title' })).toEqual({ title: 'only a title' });
    expect(schema.safeParse({ tasks: 'nope' }).success).toBe(false);
  });
});
