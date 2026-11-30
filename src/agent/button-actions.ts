/**
 * Button actions: tool calls a reply can bind to an `action` button (reply-buttons.ts; one call, or several run in
 * order), run by code when the button is pressed, with no model in the loop. Only actions registered here can be bound (an allowlist): each module registers
 * the ones it owns next to the tool (e.g. upload_emoji in src/tools/emoji-files.ts).
 *
 * The arguments are fixed when the reply goes out: `prepareButtonActions` parses and checks them then (an action that
 * fails the check becomes a plain prompt button and the reply tool's result says why), and `runButtonAction` checks
 * them again on the press (things change in between) before running. Who pressed is the speaker of the run: limits and
 * access checks apply to them.
 */
import type { z } from 'zod';
import { log } from '../log.js';
import { buttonWho, type ActionCall, type ButtonOutcome, type ButtonResponse, type ButtonWho } from './reply-buttons.js';

export interface ButtonActionContext {
  threadId: string;
  channelId: string;
  /** At prepare time: the person the reply answers. At press time: who pressed. */
  speakerId: string;
  /**
   * Unique per press of one button and per call (idempotency for the side effect): the press's key for the first call,
   * `<key>:<i>` for call i of a several-call button. Absent at prepare time.
   */
  key?: string;
  /** The press's own key (the reply_buttons row id), the same for every call of the button. Absent at prepare time. */
  pressKey?: string;
}

export interface ButtonActionDef<A = any> {
  /** The tool name the model refers to (`action.tool` / `actions[].tool`). */
  name: string;
  args: z.ZodType<A>;
  /**
   * Who may press a button bound to this action when the reply doesn't say (`who`). Default: the requester (the
   * person the reply answered), like every action button. A several-call button gets `anyone` only if every call's
   * action says so.
   */
  who?: ButtonWho;
  /** Null when the action can run with these arguments, else why not (said to the model / the presser). */
  check(ctx: ButtonActionContext, args: A): Promise<string | null>;
  run(ctx: ButtonActionContext & { key: string }, args: A): Promise<ButtonOutcome>;
}

const actions = new Map<string, ButtonActionDef>();

export function registerButtonAction<A>(def: ButtonActionDef<A>): void {
  if (actions.has(def.name)) throw new Error(`button action ${def.name} registered twice`);
  actions.set(def.name, def as ButtonActionDef);
}

export function buttonActionNames(): string[] {
  return [...actions.keys()];
}

type Parsed = { def: ButtonActionDef; args: unknown } | { error: string };

function parse(c: ActionCall): Parsed {
  const def = actions.get(c.tool);
  if (!def) {
    const names = buttonActionNames();
    return { error: `"${c.tool}" can't run from a button${names.length ? ` (button actions: ${names.join(', ')})` : ' (no button actions are available)'}` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(c.args);
  } catch {
    return { error: 'its args are not valid JSON' };
  }
  const args = def.args.safeParse(raw);
  if (!args.success) return { error: `its args don't fit ${def.name}: ${args.error.issues.map((i) => `${i.path.join('.') || 'args'}: ${i.message}`).join('; ')}` };
  return { def, args: args.data };
}

/** Why one call can't run (parse + check), or null. */
async function problemOf(c: ActionCall, ctx: ButtonActionContext): Promise<string | null> {
  const p = parse(c);
  if ('error' in p) return p.error;
  return p.def.check(ctx, p.args).catch((err) => {
    log.warn({ err, action: c.tool }, 'button action check failed');
    return 'it could not be checked';
  });
}

/**
 * Check the action buttons of a reply about to go out: every call of each. A button with a call that can't run becomes
 * a prompt button (keeping its `who`), with a note for the model naming each failing call. Without a `who`, a button whose
 * calls all default to `anyone` gets that (else the requester, the action default).
 */
export async function prepareButtonActions(labels: readonly string[], responses: readonly (ButtonResponse | null)[], ctx: ButtonActionContext): Promise<{ responses: (ButtonResponse | null)[]; notes: string[] }> {
  const notes: string[] = [];
  const out = await Promise.all(
    responses.map(async (r, i) => {
      if (r?.kind !== 'action') return r;
      const problems = await Promise.all(r.calls.map((c) => problemOf(c, ctx)));
      if (problems.every((x) => !x)) {
        const anyone = r.calls.every((c) => actions.get(c.tool)?.who === 'anyone');
        return !r.who && anyone ? { ...r, who: 'anyone' as const } : r;
      }
      const several = r.calls.length > 1;
      const why = problems.flatMap((problem, j) => (problem ? [`${several ? `action ${j + 1} (${r.calls[j]!.tool})` : r.calls[j]!.tool}: ${problem}`] : []));
      notes.push(`Button "${labels[i]}" can't run ${why.join('; ')}. It starts a turn like a normal button instead.`);
      return buttonWho(r) === 'requester' ? ({ kind: 'prompt', who: 'requester' } as const) : null;
    }),
  );
  return { responses: out, notes };
}

/** Run one call: re-check, then run. Never throws. */
async function runCall(c: ActionCall, ctx: ButtonActionContext & { key: string }): Promise<ButtonOutcome> {
  const p = parse(c);
  if ('error' in p) return { ok: false, text: `Can't run ${c.tool}: ${p.error}.` };
  try {
    const problem = await p.def.check(ctx, p.args);
    if (problem) return { ok: false, text: problem };
    return await p.def.run(ctx, p.args);
  } catch (err) {
    log.warn({ err, action: c.tool, threadId: ctx.threadId }, 'button action failed');
    return { ok: false, text: `${c.tool} failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Where a several-call press keeps how each finished step went, so a resumed press (the worker died) skips them. */
export interface StepProgress {
  load(): Promise<(ButtonOutcome | null | undefined)[]>;
  save(index: number, outcome: ButtonOutcome): Promise<void>;
}

/**
 * Run an action button's bound calls for a press, in order. Never throws: a failure is an outcome with ok = false.
 * One call: its outcome. Several: each is checked just before it runs, and a failed one doesn't stop the rest (the
 * calls are fixed and independent, e.g. two emoji uploads); the outcome is ok only if all were, with `steps` saying how
 * each went. Call i > 0 gets the idempotency key `<key>:<i>` (call 0 keeps `key`); `pressKey` is the press's own key.
 * With `progress`, finished steps are recorded as they go and reused on a resumed press.
 */
export async function runButtonAction(r: Extract<ButtonResponse, { kind: 'action' }>, ctx: ButtonActionContext & { key: string }, progress?: StepProgress): Promise<ButtonOutcome> {
  const run = (c: ActionCall, i: number) => runCall(c, { ...ctx, key: i ? `${ctx.key}:${i}` : ctx.key, pressKey: ctx.key });
  if (r.calls.length === 1) return run(r.calls[0]!, 0);
  const before = (await progress?.load().catch((err) => (log.warn({ err }, 'loading button action progress failed'), null))) ?? [];
  const outs: ButtonOutcome[] = [];
  for (const [i, c] of r.calls.entries()) {
    // A resumed press: a step that already finished isn't re-checked or re-run (its check could now fail on what it did).
    const done = before[i];
    if (done) {
      outs.push(done);
      continue;
    }
    const out = await run(c, i);
    outs.push(out);
    await progress?.save(i, out).catch((err) => log.warn({ err }, 'saving button action progress failed'));
  }
  const steps = outs.map((o, i) => ({ tool: r.calls[i]!.tool, ok: o.ok, text: o.text }));
  const ok = outs.every((o) => o.ok);
  const notes = outs.map((o) => o.note).filter(Boolean);
  return {
    ok,
    text: steps.map((s, i) => `${i + 1}. ${s.tool}: ${s.ok ? 'done' : 'failed'}${s.text ? ` - ${s.text}` : ''}`).join('\n'),
    ...(ok && notes.length ? { note: notes.join('\n') } : {}),
    steps,
  };
}
