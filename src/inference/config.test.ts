import '../tools/test-env.js';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../config.js';
import { log } from '../log.js';
import { isClaude, modelDisplayName, modelsConfig, ModelsFileError, parseModelsFile, resetModelsConfig, SLOTS } from './config.js';

const example = () => JSON.parse(readFileSync('models.example.json', 'utf8'));
const KEYS = { HACKCLUB_AI_KEY: 'hc', ANTHROPIC_API_KEY: 'an', OPENROUTER_KEY: 'or' };
/** The example with something changed. */
const file = (change: (f: any) => void) => {
  const f = example();
  change(f);
  return f;
};
const problems = (raw: unknown, keys: Record<string, string> = KEYS): string[] => {
  try {
    parseModelsFile(raw, keys);
  } catch (err) {
    if (err instanceof ModelsFileError) return err.problems;
    throw err;
  }
  return [];
};

describe('parseModelsFile', () => {
  it('reads the example: every slot, in order, with endpoints filled in', () => {
    const c = parseModelsFile(example(), KEYS);
    expect(Object.keys(c.slots)).toEqual([...SLOTS]);
    expect(c.missingKeys).toEqual([]);
    const { models, effort } = c.slots.front;
    expect(effort).toBe('low');
    expect(models.map((m) => [m.key, m.name, m.claude, m.fallbackFooter])).toEqual([
      ['haiku-hc', 'Claude Haiku 5.5', true, false],
      ['haiku', 'Claude Haiku 5.5', true, false],
      ['luna', 'GPT-6 Luna', false, true],
    ]);
    expect(models[1]).toMatchObject({ id: 'claude-haiku-5-5', reasoning: true, timeoutMs: 90_000, endpoint: { name: 'anthropic', api: 'anthropic', url: 'https://api.anthropic.com/v1', apiKey: 'an' } });
  });

  it('takes the optional settings and an endpoint without a key', () => {
    const c = parseModelsFile(
      file((f) => {
        f.endpoints.local = { api: 'openai', url: 'http://localhost:11434/v1/' };
        f.models.tiny = { endpoint: 'local', id: 'tiny:3b', name: 'Tiny', claude: true, reasoning: false, timeoutSec: 5 };
        f.slots.background = { models: ['tiny'] };
      }),
      KEYS,
    );
    expect(c.slots.background).toEqual({
      slot: 'background',
      models: [{ key: 'tiny', id: 'tiny:3b', name: 'Tiny', fallbackFooter: false, claude: true, reasoning: false, timeoutMs: 5000, endpoint: { name: 'local', api: 'openai', url: 'http://localhost:11434/v1' } }],
    });
  });

  it("skips models whose endpoint's key isn't set, and says which", () => {
    const c = parseModelsFile(example(), { OPENROUTER_KEY: 'or', HACKCLUB_AI_KEY: '' });
    expect(c.slots.front.models.map((m) => m.key)).toEqual(['luna']);
    expect(c.missingKeys).toEqual(['HACKCLUB_AI_KEY', 'ANTHROPIC_API_KEY']);
    expect(problems(file((f) => (f.slots.front.models = ['haiku'])), { OPENROUTER_KEY: 'or' })).toEqual(['slots.front: none of its models can be used, set ANTHROPIC_API_KEY']);
  });

  it('lists every problem by where it is', () => {
    expect(
      problems(
        file((f) => {
          f.models.luna.endpoint = 'nope';
          f.slots.front.models = ['haiku', 'haiku', 'constructor'];
        }),
      ),
    ).toEqual(['models.luna.endpoint: no endpoint called "nope"', 'slots.front.models.1: "haiku" is listed twice', 'slots.front.models.2: no model called "constructor"']);
    const bad = problems(
      file((f) => {
        f.endpoints.anthropic.api = 'gemini';
        f.endpoints.openrouter.url = 'openrouter.ai';
        f.endpoints.hackclub.url = 'https://x.test/v1?version=1';
        f.models.haiku.footer = true;
        f.slots.child.models = [];
        delete f.slots.yesno;
        f.slots.extra = { models: ['haiku'] };
      }),
    ).join('\n');
    for (const where of ['endpoints.anthropic.api', 'endpoints.openrouter.url', 'endpoints.hackclub.url', 'models.haiku', 'slots.child.models', 'slots.yesno', 'slots: ']) expect(bad).toContain(where);
    expect(problems([])[0]).toMatch(/^file: /);
  });
});

describe('modelsConfig', () => {
  let dir: string;
  let path: string;
  const saved = env.MODELS_FILE;
  let clock = 1_800_000_000;
  /** Writes the file with a new mtime, and lets the re-read interval pass. */
  const write = (content: unknown) => {
    writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
    utimesSync(path, ++clock, clock);
    vi.setSystemTime(Date.now() + 6000);
  };
  const frontKeys = () => modelsConfig().slots.front.models.map((m) => m.key);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    for (const [k, v] of Object.entries(KEYS)) vi.stubEnv(k, v);
    dir = mkdtempSync(join(tmpdir(), 'models-'));
    path = join(dir, 'models.json');
    (env as any).MODELS_FILE = path;
    resetModelsConfig();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true });
    (env as any).MODELS_FILE = saved;
    resetModelsConfig();
  });

  it('picks up changes, and keeps the last good version when the file breaks or disappears', () => {
    const error = vi.spyOn(log, 'error').mockImplementation(() => undefined as any);
    try {
      write(file((f) => (f.slots.front.models = ['haiku'])));
      expect(frontKeys()).toEqual(['haiku']);
      write(file((f) => (f.slots.front.models = ['luna'])));
      expect(frontKeys()).toEqual(['luna']);
      write('{ oops');
      expect(frontKeys()).toEqual(['luna']);
      expect(error).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 6000);
      expect(frontKeys()).toEqual(['luna']);
      expect(error).toHaveBeenCalledTimes(1); // once per change
      rmSync(path);
      vi.setSystemTime(Date.now() + 6000);
      expect(frontKeys()).toEqual(['luna']);
      write(file((f) => (f.slots.front.models = ['haiku-hc'])));
      expect(frontKeys()).toEqual(['haiku-hc']);
    } finally {
      error.mockRestore();
    }
  });

  it('refuses a broken or missing file at the start', () => {
    expect(() => modelsConfig()).toThrow(/MODELS_FILE is set to .*no such file/);
    write('{ oops');
    expect(() => modelsConfig()).toThrow(ModelsFileError);
  });

  it('uses the example without a file, until there is one', () => {
    (env as any).MODELS_FILE = undefined;
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      expect(frontKeys()).toEqual(['haiku-hc', 'haiku', 'luna']);
      write(file((f) => (f.slots.front.models = ['luna'])));
      expect(frontKeys()).toEqual(['luna']);
    } finally {
      cwd.mockRestore();
    }
  });
});

describe('model names', () => {
  it('spots Claude models by id', () => {
    for (const id of ['claude-haiku-5-5', 'anthropic/claude-sonnet-5.5', 'us.anthropic.claude-sonnet-5-5']) expect(isClaude(id)).toBe(true);
    for (const id of ['openai/gpt-6-luna', 'someone/not-claude-7b']) expect(isClaude(id)).toBe(false);
  });

  it('names models for people', () => {
    expect(modelDisplayName('claude-haiku-5-5')).toBe('Claude Haiku 5.5');
    expect(modelDisplayName('anthropic/claude-sonnet-5.5')).toBe('Claude Sonnet 5.5');
    expect(modelDisplayName('claude-opus-5')).toBe('Claude Opus 5');
    expect(modelDisplayName('openai/gpt-6-luna')).toBe('GPT-6 Luna');
    expect(modelDisplayName('mock')).toBe('mock');
  });
});
