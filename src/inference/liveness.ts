/**
 * Lets the chain see that a stream is alive while the model says nothing. Claude thinks without streaming it, which can
 * take minutes: meanwhile endpoints only send keep-alives (Anthropic `ping` events, OpenRouter SSE comments), which the
 * AI SDK providers drop. So it is watched where the bytes arrive.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const listener = new AsyncLocalStorage<() => void>();

/** Runs `fn`; responses it fetches with `watchedFetch` call `onBytes` for everything that arrives. */
export function onBytesDuring<T>(onBytes: () => void, fn: () => T): T {
  return listener.run(onBytes, fn);
}

/** `fetch` for the model clients. */
export const watchedFetch: typeof fetch = async (input, init) => {
  const onBytes = listener.getStore();
  const res = await fetch(input, init);
  if (!onBytes) return res;
  onBytes();
  if (!res.body) return res;
  const watched = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        onBytes();
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(watched, { status: res.status, statusText: res.statusText, headers: res.headers });
};
