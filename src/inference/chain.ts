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
 * can still fall back. `custom` covers provider markers such as Anthropic's `message_start`.
 */
const PREAMBLE = new Set(['stream-start', 'response-metadata', 'raw', 'text-start', 'reasoning-start', 'custom']);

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
   * What to try for one call: the current model, the ones after it, then the ones before it. Those cooling down (also
   * one whose endpoint's budget ran out during this call) come last, soonest back first: better a long shot than none.
   */
  private attempts(): { next(): C | undefined; more(): boolean } {
    const at = this.candidates.indexOf(this.current);
    const left = [...this.candidates.slice(at), ...this.candidates.slice(0, at)];
    return {
      more: () => left.length > 0,
      next: () => {
        if (!left.length) return undefined;
        const now = Date.now();
        const ready = left.findIndex((c) => skipUntil(c) <= now);
        const i = ready >= 0 ? ready : left.reduce((best, c, j) => (skipUntil(c) < skipUntil(left[best]!) ? j : best), 0);
        return left.splice(i, 1)[0];
      },
    };
  }

  async doGenerate(options: CallOptions): Promise<GenerateResult> {
    const attempts = this.attempts();
    const deadline = Date.now() + (this.limitMs ?? Infinity);
    for (let c = attempts.next()!; ; ) {
      // The last model may use all the time there is: the caller's own limit ends it.
      const share = attempts.more() ? (deadline - Date.now()) * LIMIT_SHARE : Infinity;
      const dog = new Watchdog(c.model.modelId, { totalMs: Math.min(c.timeoutMs * 2, share) }, options.abortSignal);
      let result: GenerateResult;
      try {
        result = await dog.race(c.model.doGenerate({ ...options, abortSignal: dog.signal }));
      } catch (err) {
        if (aborted(options)) throw err;
        noteFailure(c, err);
        const next = attempts.next();
        if (!next) throw err;
        c = next;
        continue;
      } finally {
        dog.stop();
      }
      if (result.finishReason?.unified === 'content-filter' && !result.content.some((p) => OUTPUT_CONTENT.has(p.type)) && !aborted(options)) {
        const next = attempts.next();
        if (next) {
          noteRefusal(c, result.usage);
          c = next;
          continue;
        }
      }
      this.answered = c;
      return result;
    }
  }

  async doStream(options: CallOptions): Promise<StreamResult> {
    const attempts = this.attempts();
    for (let c = attempts.next()!; ; ) {
      const dog = new Watchdog(c.model.modelId, { silentMs: c.timeoutMs, totalMs: c.timeoutMs * THINKING_FACTOR }, options.abortSignal);
      let reader: ReadableStreamDefaultReader<StreamPart> | undefined;
      let next: C | undefined;
      try {
        const { model } = c;
        const result = await dog.race(onBytesDuring(dog.alive, () => model.doStream({ ...options, abortSignal: dog.signal })));
        reader = result.stream.getReader();
        // Hold back preamble parts until output starts, so a stream that errors first can be swapped out.
        const held: StreamPart[] = [];
        let failed = false;
        for (;;) {
          const { done, value: part } = await dog.race(reader.read());
          if (done) break;
          if (part.type === 'error' && !aborted(options)) {
            failed = true;
            noteFailure(c, part.error);
            next = attempts.next();
          } else if (part.type === 'finish' && part.finishReason?.unified === 'content-filter' && !aborted(options)) {
            next = attempts.next();
            if (next) noteRefusal(c, part.usage);
          }
          if (next) break;
          held.push(part);
          if (!PREAMBLE.has(part.type)) break;
          dog.alive();
        }
        if (!next) {
          if (!failed) this.answered = c;
          return { ...result, stream: resume(held, reader) };
        }
        reader.cancel().catch(() => {});
      } catch (err) {
        reader?.cancel().catch(() => {});
        if (aborted(options)) throw err;
        noteFailure(c, err);
        next = attempts.next();
        if (!next) throw err;
      } finally {
        dog.stop();
      }
      c = next;
    }
  }
}

function aborted(options: CallOptions): boolean {
  return options.abortSignal?.aborted === true;
}

function noteFailure(c: Candidate, err: unknown): void {
  const f = classifyModelError(err);
  const message = typeof (err as Error)?.message === 'string' ? (err as Error).message : errorText(err);
  c.cooldowns[f.scope].note(f, { modelId: c.model.modelId, status: errorStatus(err), err: message.slice(0, 300) });
}

/**
 * The provider's safety filter refused the call before it said anything (Anthropic's `refusal` stop reason, mapped
 * to `content-filter`). Not a provider failure, so no cooldown: the next model (another provider, or another model
 * family) gets a try.
 */
function noteRefusal(c: Candidate, usage?: unknown): void {
  log.warn({ modelId: c.model.modelId, provider: c.cooldowns.endpoint.provider, usage }, 'model refused (content filter) before any output, trying the next one');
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
