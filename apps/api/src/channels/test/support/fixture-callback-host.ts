import { createCallbackBodyMiddleware, type CallbackHostRequest } from '../../callback-host.js';

/**
 * The fixture callback host: the production middleware over an in-memory request stream.
 *
 * Production offers no way to hand a route a body the host did not read — the verdict lives in
 * the host module's own `WeakMap`, keyed by the request object — so a test that wants a bounded
 * read runs the same middleware over a fixture stream. The cap, the encoding rules, the drain
 * and the recorded marker are the deployed ones; only the transport is synthetic.
 *
 * This is test support, deliberately not a production export: a convenience stamping function
 * in the host module would be exactly the bypass the host exists to prevent.
 */
export async function hostCallbackRequest<T extends object>(
  request: T,
  rawBody: string | Uint8Array,
  options: { readonly maxBytes?: number } = {},
): Promise<T> {
  const chunks = typeof rawBody === 'string' ? [new TextEncoder().encode(rawBody)] : [rawBody];
  const middleware = createCallbackBodyMiddleware(options);
  const streamed = Object.assign(request, {
    [Symbol.asyncIterator]: () => chunks[Symbol.iterator](),
  }) as unknown as CallbackHostRequest & AsyncIterable<Uint8Array>;

  // The same object is handed to the middleware and returned to the caller: the recorded
  // verdict is keyed by identity, exactly as it is for a hosting request.
  let failure: unknown;
  await middleware(streamed, undefined, (error) => {
    failure = error;
  });
  if (failure !== undefined) throw failure;
  return request;
}
