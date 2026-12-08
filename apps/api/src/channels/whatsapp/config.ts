import {
  createFixtureTransport,
  createUnconfiguredTransport,
  type WhatsAppBusinessNumber,
  type WhatsAppTransport,
} from './channel-package.js';

/**
 * Configuration for the WhatsApp channel, read from the environment.
 *
 * The channel fails closed on each missing value rather than at import time: without an
 * app secret every callback is rejected, without a business number every callback is
 * unknown, and without a transport every reply is refused. Nothing here reads, logs or
 * returns a secret value, and `live` is deliberately not a mode yet — sending a real
 * message needs a provider client, credentials and sandbox evidence, which is a J and
 * pilot-owner decision.
 */

export type WhatsAppTransportMode = 'disabled' | 'fixture';

export interface WhatsAppChannelConfig {
  readonly appSecret?: string;
  readonly verifyToken?: string;
  readonly numbers: readonly WhatsAppBusinessNumber[];
  readonly transportMode: WhatsAppTransportMode;
}

export interface WhatsAppConfigIssue {
  readonly variable: string;
  readonly detail: string;
}

export interface WhatsAppConfigResult {
  readonly config: WhatsAppChannelConfig;
  readonly issues: readonly WhatsAppConfigIssue[];
}

const E164 = /^\+[1-9][0-9]{7,14}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function present(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value.trim();
}

function readTransportMode(
  value: string | undefined,
  issues: WhatsAppConfigIssue[],
): WhatsAppTransportMode {
  const mode = present(value) ?? 'disabled';
  if (mode === 'disabled' || mode === 'fixture') return mode;
  issues.push({
    variable: 'WHATSAPP_TRANSPORT',
    detail: `"${mode}" is not an implemented transport; use disabled or fixture until a provider client is wired`,
  });
  return 'disabled';
}

export function readWhatsAppConfig(env: Readonly<Record<string, string | undefined>>): WhatsAppConfigResult {
  const issues: WhatsAppConfigIssue[] = [];
  const appSecret = present(env.WHATSAPP_APP_SECRET);
  const verifyToken = present(env.WHATSAPP_VERIFY_TOKEN);
  const companyId = present(env.WHATSAPP_COMPANY_ID);
  const phoneNumberId = present(env.WHATSAPP_PHONE_NUMBER_ID);
  const displayNumber = present(env.WHATSAPP_DISPLAY_NUMBER);
  const transportMode = readTransportMode(env.WHATSAPP_TRANSPORT, issues);

  if (appSecret === undefined) {
    issues.push({
      variable: 'WHATSAPP_APP_SECRET',
      detail: 'without the app secret every callback is rejected, so this channel answers nothing',
    });
  }
  if (verifyToken === undefined) {
    issues.push({
      variable: 'WHATSAPP_VERIFY_TOKEN',
      detail: 'without a verify token the provider subscription handshake is refused',
    });
  }

  const numbers: WhatsAppBusinessNumber[] = [];
  if (companyId === undefined || phoneNumberId === undefined || displayNumber === undefined) {
    issues.push({
      variable: 'WHATSAPP_COMPANY_ID/WHATSAPP_PHONE_NUMBER_ID/WHATSAPP_DISPLAY_NUMBER',
      detail: 'a business number needs a company, a provider phone number id and an E.164 display number',
    });
  } else if (!UUID.test(companyId)) {
    issues.push({ variable: 'WHATSAPP_COMPANY_ID', detail: 'the company id must be a UUID' });
  } else if (!E164.test(displayNumber)) {
    issues.push({ variable: 'WHATSAPP_DISPLAY_NUMBER', detail: 'the display number must be E.164, for example +61412345678' });
  } else {
    numbers.push({ companyId, phoneNumberId, displayPhoneNumber: displayNumber });
  }

  return { config: { appSecret, verifyToken, numbers, transportMode }, issues };
}

/**
 * The transport a mode selects. `disabled` is the default binding and cannot send:
 * a half-configured deployment must not message a customer. `fixture` records sends
 * locally for development and tests.
 */
export function selectTransport(mode: WhatsAppTransportMode): WhatsAppTransport {
  if (mode === 'fixture') return createFixtureTransport();
  return createUnconfiguredTransport();
}
