import { isSmsAddress, type SmsEndpoint, type SmsEndpointDirectory, type SmsSigningSecretResolver } from '@teekirol/integrations/dist/channels/sms/index.js';

/**
 * Channel configuration.
 *
 * The endpoints and signing secrets are supplied by the composition root at start-up —
 * they are deployment configuration, not repository content, and this file reads no
 * environment variable and holds no credential. A pilot number and its provider secret are
 * provisioned by the pilot owner; wiring them here is deliberately an explicit act.
 */

export interface SmsEndpointConfig {
  readonly endpointId: string;
  readonly companyId: string;
  readonly address: string;
  readonly providerId: string;
  readonly secretId: string;
  readonly label?: string;
}

export interface SmsChannelConfig {
  readonly endpoints: readonly SmsEndpointConfig[];
  /** Secret values by reference. Never logged, never persisted by this package. */
  readonly secrets: Readonly<Record<string, string>>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Validates configuration at start-up, so a misconfigured endpoint fails loudly once. */
export function defineSmsChannelConfig(config: SmsChannelConfig): SmsChannelConfig {
  const problems: string[] = [];
  const seen = new Set<string>();

  for (const endpoint of config.endpoints) {
    if (!endpoint.endpointId) problems.push('an endpoint has no endpointId');
    if (seen.has(endpoint.endpointId)) problems.push(`endpointId ${endpoint.endpointId} is configured twice`);
    seen.add(endpoint.endpointId);
    if (!UUID.test(endpoint.companyId)) problems.push(`${endpoint.endpointId}: companyId is not a UUID`);
    if (!isSmsAddress(endpoint.address)) problems.push(`${endpoint.endpointId}: address ${endpoint.address} is not E.164`);
    if (!endpoint.providerId) problems.push(`${endpoint.endpointId}: providerId is required`);
    if (!endpoint.secretId) problems.push(`${endpoint.endpointId}: secretId is required`);
    if (!config.secrets[endpoint.secretId]) {
      problems.push(`${endpoint.endpointId}: no secret is configured for ${endpoint.secretId}`);
    }
  }
  if (config.endpoints.length === 0) problems.push('no SMS endpoint is configured, so the channel cannot accept a callback');

  if (problems.length > 0) {
    throw new Error(`invalid SMS channel configuration: ${problems.join('; ')}`);
  }
  return config;
}

export function createConfiguredEndpointDirectory(config: SmsChannelConfig): SmsEndpointDirectory {
  const endpoints = config.endpoints.map<SmsEndpoint>((endpoint) => ({ ...endpoint }));
  return {
    async findByEndpointId(endpointId) {
      return endpoints.find((endpoint) => endpoint.endpointId === endpointId) ?? null;
    },
  };
}

export function createConfiguredSecrets(config: SmsChannelConfig): SmsSigningSecretResolver {
  return {
    async resolve(secretId) {
      return Object.prototype.hasOwnProperty.call(config.secrets, secretId) ? config.secrets[secretId] : null;
    },
  };
}
