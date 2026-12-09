import type { ChannelAddress } from '@teekirol/shared-types';

/**
 * Which business number a callback belongs to, and therefore which company it acts for.
 *
 * The company boundary comes from the configured number, never from the payload: a
 * callback that names an unknown `phone_number_id` is rejected rather than guessed.
 */
export interface WhatsAppBusinessNumber {
  /** Provider id of the business number (`metadata.phone_number_id`). */
  readonly phoneNumberId: string;
  readonly companyId: string;
  /** E.164 display number of the business line, e.g. `+61412345678`. */
  readonly displayPhoneNumber: string;
  /** Provider template namespace; used for outbound template replies. */
  readonly templateNamespace?: string;
}

export interface WhatsAppNumberRegistry {
  resolve(phoneNumberId: string): WhatsAppBusinessNumber | undefined;
  resolveByDisplayNumber(displayPhoneNumber: string): WhatsAppBusinessNumber | undefined;
}

export function whatsappAddress(number: WhatsAppBusinessNumber): ChannelAddress {
  return { channel: 'whatsapp', address: number.displayPhoneNumber };
}

export function normalizePhoneNumber(raw: string): string | undefined {
  const digits = raw.replace(/[^0-9]/g, '');
  if (digits.length < 7 || digits.length > 15) return undefined;
  return `+${digits}`;
}

/** Static registry, built from configuration. */
export function createNumberRegistry(numbers: readonly WhatsAppBusinessNumber[]): WhatsAppNumberRegistry {
  const byPhoneNumberId = new Map<string, WhatsAppBusinessNumber>();
  const byDisplayNumber = new Map<string, WhatsAppBusinessNumber>();
  for (const number of numbers) {
    byPhoneNumberId.set(number.phoneNumberId, number);
    byDisplayNumber.set(number.displayPhoneNumber, number);
  }
  return {
    resolve(phoneNumberId: string): WhatsAppBusinessNumber | undefined {
      return byPhoneNumberId.get(phoneNumberId);
    },
    resolveByDisplayNumber(displayPhoneNumber: string): WhatsAppBusinessNumber | undefined {
      return byDisplayNumber.get(displayPhoneNumber);
    },
  };
}

/** A registry with no numbers: every callback is rejected as an unknown number. */
export function createEmptyNumberRegistry(): WhatsAppNumberRegistry {
  return createNumberRegistry([]);
}
