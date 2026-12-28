/** Runs a call on the first model of a list that works. */
import type { LanguageModelV4 } from '@openrouter/ai-sdk-provider';
import type { CallOptions } from './adapt.js';
import { classifyModelError, errorStatus, errorText, ModelTimeout, type ProviderCooldown } from './failures.js';
import { onBytesDuring } from './liveness.js';
import { log } from '../log.js';

type GenerateResult = Awaited<ReturnType<LanguageModelV4['doGenerate']>>;
type StreamResult = Awaited<ReturnType<LanguageModelV4['doStream']>>;
type StreamPart = StreamResult['stream'] extends ReadableStream<infer P> ? P : never;

export interface Candidate {
  model: LanguageModelV4;
  /** Shared by every model on the endpoint (a budget is per key) / by every use of this model on it. */
  cooldowns: { endpoint: ProviderCooldown; model: ProviderCooldown };
  /** Longest a stream may be dead silent before its first output; a call that isn't streamed gets twice that for the whole answer. */
  timeoutMs: number;
}

/** A stream that is alive but has no output yet (thinking, or stuck behind keep-alives) gets this many times `timeoutMs`. */
const THINKING_FACTOR = 4;

/** With a job's time limit: how much of what is left one model gets while there are others to try after it. */
const LIMIT_SHARE = 2 / 3;

/**
 * Stream parts that come before any model output; an error (or a content-filter finish) before the first other part
 * can still fall back. Responses can finish an empty reasoning block before any output. A reasoning delta
 * still counts as output. `custom` covers provider markers such as Anthropic's `message_start`.
 */
const PREAMBLE = new Set(['stream-start', 'response-metadata', 'raw', 'text-start', 'reasoning-start', 'reasoning-end', 'custom']);

/** Content that counts as model output (a refusal with only these missing is still "nothing said"). */
const OUTPUT_CONTENT = new Set(['text', 'tool-call', 'reasoning', 'file']);

const skipUntil = (c: Candidate) => Math.max(c.cooldowns.endpoint.skipUntil, c.cooldowns.model.skipUntil);

/**
 * Aborts an attempt that shows no sign of life (`alive`) for `silentMs`, or isn't done after `totalMs`. `race` also ends
 * the wait if the model ignores the abort.
 */
class Watchdog {
  private readonly ctrl = new AbortController();
  private readonly silentMs: number | undefined;
  private silence: NodeJS.Timeout | undefined;
  private readonly total: NodeJS.Timeout;
  private stopped = false;
  private readonly expired: Promise<never>;
  private expire!: (err: Error) => void;
  readonly signal: AbortSignal;

  constructor(private readonly modelId: string, limits: { silentMs?: number; totalMs: number }, outer: AbortSignal | undefined) {
    this.signal = outer ? AbortSignal.any([outer, this.ctrl.signal]) : this.ctrl.signal;
    this.expired = new Promise<never>((_, reject) => (this.expire = reject));
    this.expired.catch(() => {});
    this.silentMs = limits.silentMs;
    this.total = this.after(limits.totalMs);
    this.alive();
  }

  private after(ms: number): NodeJS.Timeout {
    return setTimeout(() => {
      const err = new ModelTimeout(this.modelId, ms);
      this.expire(err);
      this.ctrl.abort(err);
    }, ms);
  }

  readonly alive = (): void => {
    if (this.stopped || this.silentMs === undefined) return;
    clearTimeout(this.silence);
    this.silence = this.after(this.silentMs);
  };

  stop(): void {
    this.stopped = true;
    clearTimeout(this.silence);
    clearTimeout(this.total);
  }

  race<T>(p: PromiseLike<T>): Promise<T> {
    return Promise.race([p, this.expired]);
  }
}

/**
 * A list of models as one model. Each call goes to the first one that isn't cooling down and moves on when it fails
 * before producing output; once text or a tool call has streamed, errors surface as usual. The model that answered
 * goes first from then on: one chain per agent run keeps the run on one model (its prompt cache, its own reasoning in
 * the history) instead of going back up the list between steps.
 */
export class ModelChain<C extends Candidate> implements LanguageModelV4 {
  readonly specificationVersion = 'v4';
  /** None: a URL one model could fetch itself may be out of another's reach, so the AI SDK downloads files. */
  readonly supportedUrls = {};
  private answered: C | null = null;

  /** `limitMs`: the time limit the caller puts on a call that isn't streamed, shared out so a hung model leaves some for the next. */
  constructor(private readonly candidates: readonly [C, ...C[]], private readonly limitMs?: number) {}

  /** The model that answered the latest call; before the first one, the first in the list. */
  get current(): C {
    return this.answered ?? this.candidates[0];
  }

  get provider(): string {
    return this.current.model.provider;
  }

  get modelId(): string {
    return this.current.model.modelId;
  }

  /**
   * Goes through the models for one call: the current one, the ones after it, then the ones before it. Those cooling
   * down (also one whose endpoint's budget ran out during this call) come last, soonest back first: better a long shot
   * than none. `attempt` throws only to give up on the call (it was aborted).
   */
  private async run<T>(attempt: (c: C, last: boolean) => Promise<Outcome<T>>): Promise<T> {
    const at = this.candidates.indexOf(this.current);
    const left = [...this.candidates.slice(at), ...this.candidates.slice(0, at)];
    const take = (): C | undefined => {
      const now = Date.now();
      const ready = left.findIndex((c) => skipUntil(c) <= now);
      const i = ready >= 0 ? ready : left.reduce((best, c, j) => (skipUntil(c) < skipUntil(left[best]!) ? j : best), 0);
      return left.splice(i, 1)[0];
    };
    /** Still an answer (callers have something to say about it), if no other model has a better one. */
    let refusal: { by: C; result: T } | undefined;
    for (let c = take()!; ; ) {
      const o = await attempt(c, !left.length);
      if (o.kind === 'failed') noteFailure(c, o);
      if (o.kind === 'refused') refusal ??= { by: c, result: o.result };
      const next = o.kind === 'answered' ? undefined : take();
      if (o.kind === 'failed' && (next || refusal)) o.discard?.();
      if (next) {
        if (o.kind === 'refused') log.warn({ modelId: c.model.modelId, provider: c.cooldowns.endpoint.provider, usage: o.usage }, 'model refused (content filter) before any output, trying the next one');
        c = next;
        continue;
      }
      const final = o.kind === 'answered' ? { by: c, result: o.result } : refusal;
      if (final) {
        this.answered = final.by;
        return final.result;
      }
      if (o.result) return o.result;
      throw (o as { error: unknown }).error;
    }
  }

  async doGenerate(options: CallOptions): Promise<GenerateResult> {
    const deadline = Date.now() + (this.limitMs ?? Infinity);
    return this.run<GenerateResult>(async (c, last) => {
      const full = c.timeoutMs * 2;
      // The last model may use all the time there is: the caller's own limit ends it.
      const share = last ? Infinity : (deadline - Date.now()) * LIMIT_SHARE;
      const dog = new Watchdog(c.model.modelId, { totalMs: Math.min(full, share) }, options.abortSignal);
      try {
        const result = await dog.race(c.model.doGenerate({ ...options, abortSignal: dog.signal }));
        const refused = result.finishReason?.unified === 'content-filter' && !result.content.some((p) => OUTPUT_CONTENT.has(p.type));
        return refused && !aborted(options) ? { kind: 'refused', result, usage: result.usage } : { kind: 'answered', result };
      } catch (error) {
        if (aborted(options)) throw error;
        return { kind: 'failed', error, hurried: share < full && error instanceof ModelTimeout };
      } finally {
        dog.stop();
      }
    });
  }

  async doStream(options: CallOptions): Promise<StreamResult> {
    return this.run<StreamResult>(async (c) => {
      const dog = new Watchdog(c.model.modelId, { silentMs: c.timeoutMs, totalMs: c.timeoutMs * THINKING_FACTOR }, options.abortSignal);
      let reader: ReadableStreamDefaultReader<StreamPart> | undefined;
      try {
        const opened = await dog.race(onBytesDuring(dog.alive, () => c.model.doStream({ ...options, abortSignal: dog.signal })));
        const rest = (reader = opened.stream.getReader());
        // Hold back preamble parts until output starts, so a stream that errors first can be swapped out.
        const held: StreamPart[] = [];
        for (;;) {
          const { done, value: part } = await dog.race(rest.read());
          if (!done) held.push(part);
          if (!done && PREAMBLE.has(part.type)) {
            dog.alive();
            continue;
          }
          const result = { ...opened, stream: resume(held, rest) };
          if (!done && !aborted(options)) {
            if (part.type === 'error') return { kind: 'failed', error: part.error, result, discard: () => void rest.cancel().catch(() => {}) };
            if (part.type === 'finish' && part.finishReason?.unified === 'content-filter') return { kind: 'refused', result, usage: part.usage };
          }
          return { kind: 'answered', result };
        }
      } catch (error) {
        reader?.cancel().catch(() => {});
        if (aborted(options)) throw error;
        return { kind: 'failed', error };
      } finally {
        dog.stop();
      }
    });
  }
}

/** What came of asking one model. */
type Outcome<T> =
  | { kind: 'answered'; result: T }
  /**
   * The provider's safety filter refused the call before it said anything (Anthropic's `refusal` stop reason, mapped to
   * `content-filter`). Not a provider failure, so no cooldown: the next model (another provider, or another model
   * family) gets a try.
   */
  | { kind: 'refused'; result: T; usage?: unknown }
  /** `result`: a stream that opened, then said it failed. `hurried`: it ran out of its share of the caller's time limit. */
  | { kind: 'failed'; error: unknown; result?: T; discard?: () => void; hurried?: boolean };

function aborted(options: CallOptions): boolean {
  return options.abortSignal?.aborted === true;
}

function noteFailure(c: Candidate, { error, hurried }: { error: unknown; hurried?: boolean }): void {
  const f = classifyModelError(error);
  const message = typeof (error as Error)?.message === 'string' ? (error as Error).message : errorText(error);
  // Too slow for one small job says little about the model: no cooldown, which would take it away from the agents too.
  c.cooldowns[f.scope].note(hurried ? { ...f, until: Date.now() } : f, { modelId: c.model.modelId, status: errorStatus(error), err: message.slice(0, 300) });
}

/** The parts already read, then the rest of the stream. */
function resume(held: StreamPart[], reader: ReadableStreamDefaultReader<StreamPart>): ReadableStream<StreamPart> {
  return new ReadableStream<StreamPart>({
    start(controller) {
      for (const part of held) controller.enqueue(part);
    },
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}
