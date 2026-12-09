import { createHttpWebChatClient, type FetchLike, type WebChatApi } from '@teekirol/integrations';

/**
 * Where the customer route finds its API client.
 *
 * The route depends on the `WebChatApi` interface, not on a transport. `getLoadContext` in
 * `vite.config.ts` can inject one (`{ webChatApi }`) — that is how the route's tests run
 * without a server — and otherwise the HTTP client is built from `CONCIERGE_API_URL`.
 */

export interface ChatRouteContext {
  readonly webChatApi?: WebChatApi;
}

export const DEFAULT_CONCIERGE_API_URL = 'http://localhost:3001';

export function conciergeApiUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env['CONCIERGE_API_URL'] ?? env['API_URL'] ?? DEFAULT_CONCIERGE_API_URL;
}

export function resolveWebChatApi(context: unknown, env: NodeJS.ProcessEnv = process.env): WebChatApi {
  const injected = (context as ChatRouteContext | null | undefined)?.webChatApi;
  if (injected) return injected;

  const fetchImpl: FetchLike = (url, init) => fetch(url, init as RequestInit);
  return createHttpWebChatClient({ baseUrl: conciergeApiUrl(env), fetch: fetchImpl });
}
