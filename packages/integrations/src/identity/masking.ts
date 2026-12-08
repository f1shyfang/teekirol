import type { ChannelAddress } from '@teekirol/shared-types';

const MASK = '*****';

/**
 * Mask a channel address for a customer-facing hint such as "we sent a code to
 * +61*****78". The masked form keeps the channel and enough of the address for the
 * customer to recognise it, and deliberately drops the middle of the address so a
 * transcript cannot be used to reconstruct the contact.
 */
export function maskChannelAddress(address: ChannelAddress): string {
  const raw = address.address.trim();

  const atIndex = raw.indexOf('@');
  if (atIndex > 0) {
    const local = raw.slice(0, atIndex);
    const domain = raw.slice(atIndex + 1);
    return `${local.slice(0, 1)}${MASK}@${domain}`;
  }

  const digits = raw.replace(/[^0-9]/g, '');
  if (digits.length >= 6) {
    const prefix = raw.startsWith('+') ? '+' : '';
    return `${prefix}${digits.slice(0, 2)}${MASK}${digits.slice(-2)}`;
  }

  return `${raw.slice(0, 3)}${MASK}${raw.slice(-2)}`;
}
