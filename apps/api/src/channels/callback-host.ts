import {
  Module,
  RequestMethod,
  type DynamicModule,
  type MiddlewareConsumer,
  type NestModule,
} from '@nestjs/common';
import {
  CALLBACK_BODY_MAX_BYTES,
  readBoundedCallbackBody,
  type CallbackBodyFailure,
  type CallbackHeaderBag,
} from '@teekirol/integrations';

/**
 * The one bounded callback host for the deployed provider routes.
 *
 * Email, SMS, WhatsApp and voice all authenticate a provider signature over the *original*
 * bytes of the request. A framework that has already parsed the body only offers a
 * re-serialisation, which is not what was signed, and the size then has to be judged after the
 * allocation instead of while reading. This module therefore owns the transport for those
 * routes:
 *
 * - it runs before any parser, because the application is created with `bodyParser: false`;
 * - it reads the body through the shared bounded reader, so the inclusive cap and the encoding
 *   are decided on the bytes as they arrive and a chunked body stops being buffered at the
 *   first byte past the limit;
 * - it consumes the request stream without the default destroy-on-return, so an early refusal
 *   still reaches the provider as a typed status instead of resetting the connection;
 * - it records the verdict in module-private state, keyed by the request object.
 *
 * Controllers never read `request.body`. They call `readCallbackBody`, which only answers for a
 * request this host read: the state lives in a `WeakMap` this module owns, so no caller can
 * author a verdict by putting a field on its own request object. A bootstrap that parses first,
 * or one that forgot to mount this module, fails closed instead of verifying a body nobody
 * bounded.
 *
 * Nest applies middleware in registration order and module middleware can run after a global
 * parser, so the order is not assumed: it is proven in
 * `apps/api/src/channels/test/callback-host.test.ts` through a real application, with the same
 * factory the channel modules are documented to use.
 */

/** The reader marker recorded with a body this host bounded. */
export const CALLBACK_READER = 'teekirol.bounded-callback-reader/1';

/** What the host recorded for one request. Never a parsed document. */
interface CallbackBodyState {
  readonly reader: string;
  readonly maxBytes: number;
  readonly verdict: Awaited<ReturnType<typeof readBoundedCallbackBody>>;
}

/**
 * The verdicts this host recorded, keyed by request.
 *
 * Module-private on purpose. A property on the request, even under a registered symbol, is
 * something a caller can set itself, and a body a caller stamped is not a body the host read.
 */
const CALLBACK_BODY_STATE = new WeakMap<object, CallbackBodyState>();

/** The routes the host bounds. Kept explicit so a new route cannot silently bypass it. */
const CALLBACK_ROUTES: readonly { readonly path: string; readonly method: RequestMethod }[] = [
  { path: 'channels/email/callback', method: RequestMethod.POST },
  { path: 'channels/sms/callbacks/:endpointId', method: RequestMethod.POST },
  { path: 'channels/voice/callback', method: RequestMethod.POST },
  { path: 'channels/whatsapp/webhook', method: RequestMethod.POST },
];

/** The parts of a framework request the host and the controllers read. */
export interface CallbackHostRequest {
  readonly method?: string;
  readonly headers?: CallbackHeaderBag;
}

export type CallbackBodyRead =
  | { readonly kind: 'verified'; readonly text: string; readonly byteLength: number }
  /** No bounded read was recorded: the application parsed first or never mounted the host. */
  | { readonly kind: 'unverified_reader' }
  | { readonly kind: 'rejected'; readonly failure: CallbackBodyFailure; readonly byteLength?: number };

/**
 * The original body this host bounded, or a typed refusal.
 *
 * A controller calls this before it authenticates anything. `unverified_reader` is an
 * infrastructure fault, not a provider error: the route is misconfigured and answers a
 * retryable service failure rather than accepting unbounded, already-parsed input.
 */
export function readCallbackBody(request: CallbackHostRequest): CallbackBodyRead {
  const state = CALLBACK_BODY_STATE.get(request);
  if (state === undefined) return { kind: 'unverified_reader' };
  if (state.reader !== CALLBACK_READER) return { kind: 'unverified_reader' };
  if (state.verdict.kind === 'rejected') {
    return {
      kind: 'rejected',
      failure: state.verdict.failure,
      ...(state.verdict.byteLength === undefined ? {} : { byteLength: state.verdict.byteLength }),
    };
  }
  return { kind: 'verified', text: state.verdict.text, byteLength: state.verdict.byteLength };
}

/** The safe HTTP answer for a body the host would not hand over. */
export function callbackBodyHttpFailure(
  read: Exclude<CallbackBodyRead, { kind: 'verified' }>,
): { readonly statusCode: number; readonly body: { readonly code: string } } {
  switch (read.kind) {
    case 'unverified_reader':
      // Fail closed: the route is not mounted under the bounded composition, so nothing may be
      // authenticated. A retryable status keeps the provider's copy intact.
      return { statusCode: 503, body: { code: 'callback_reader_unavailable' } };
    case 'rejected':
      switch (read.failure) {
        case 'body_too_large':
          return { statusCode: 413, body: { code: 'callback_body_too_large' } };
        case 'unsupported_encoding':
          return { statusCode: 415, body: { code: 'callback_encoding_unsupported' } };
        case 'malformed_text':
          return { statusCode: 400, body: { code: 'callback_body_not_text' } };
        case 'missing_body':
          return { statusCode: 400, body: { code: 'callback_body_missing' } };
      }
  }
}

/**
 * The cap this host enforces. A host option may tighten the platform envelope, never widen it.
 */
function hostMaxBytes(options: { readonly maxBytes?: number }): number {
  const maxBytes = options.maxBytes ?? CALLBACK_BODY_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError('the callback host cap must be a positive integer');
  }
  return Math.min(maxBytes, CALLBACK_BODY_MAX_BYTES);
}

/**
 * The request as a chunk stream, without the runtime's default destroy-on-return.
 *
 * Leaving a `for await` loop early returns the iterator, and for a hosting request stream that
 * return destroys the socket by default: the provider then sees a connection reset instead of
 * the typed refusal, and a retry looks like a transport fault. The `Readable` iterator can be
 * created with `destroyOnReturn: false`, so the host stops reading its original bytes, drains
 * a bounded amount of what is left, and lets the route answer.
 */
function requestChunks(
  request: CallbackHostRequest & Partial<AsyncIterable<Uint8Array>>,
): AsyncIterable<Uint8Array> {
  const readable = request as unknown as {
    iterator?: (options: { readonly destroyOnReturn: boolean }) => AsyncIterable<Uint8Array>;
    [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array>;
  };
  if (typeof readable.iterator === 'function') {
    return readable.iterator({ destroyOnReturn: false });
  }
  if (typeof readable[Symbol.asyncIterator] === 'function') {
    return request as AsyncIterable<Uint8Array>;
  }
  throw new TypeError('the callback host request is not a readable stream');
}

/** Record the bounded read for this request. The state never leaves this module. */
function recordCallbackBody(request: object, state: CallbackBodyState): void {
  CALLBACK_BODY_STATE.set(request, state);
}

/** The middleware the host registers. Reads the stream once and records the verdict. */
export function createCallbackBodyMiddleware(options: { readonly maxBytes?: number } = {}) {
  const maxBytes = hostMaxBytes(options);
  return async function callbackBodyMiddleware(
    request: CallbackHostRequest & AsyncIterable<Uint8Array>,
    _response: unknown,
    next: (error?: unknown) => void,
  ): Promise<void> {
    try {
      const verdict = await readBoundedCallbackBody({
        chunks: requestChunks(request),
        headers: request.headers,
        maxBytes,
        // A refused body is still consumed, within one envelope's worth, so the refusal is
        // written on a live connection instead of being lost to a reset.
        overflowDrainBytes: maxBytes,
      });
      recordCallbackBody(request, { reader: CALLBACK_READER, maxBytes, verdict });
      next();
    } catch (error) {
      next(error);
    }
  };
}

export interface CallbackHostOptions {
  /** Inclusive byte cap for one callback body. Defaults to the code ceiling, and may only tighten it. */
  readonly maxBytes?: number;
}

/**
 * The shared host module.
 *
 * Import it once, beside the channel modules, in an application created with
 * `{ bodyParser: false }`. Every deployed callback route then reads its original bytes through
 * the same bounded reader and answers the same typed statuses.
 */
export function createCallbackHostModule(options: CallbackHostOptions = {}): DynamicModule {
  const middleware = createCallbackBodyMiddleware(options);

  @Module({})
  class CallbackHostModule implements NestModule {
    configure(consumer: MiddlewareConsumer): void {
      for (const route of CALLBACK_ROUTES) {
        consumer.apply(middleware).forRoutes({ path: route.path, method: route.method });
      }
    }
  }

  return { module: CallbackHostModule };
}
