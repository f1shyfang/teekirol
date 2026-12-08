import { Prisma } from '@prisma/client';

import { conflict, contractViolation, notFound } from './errors.js';

/**
 * Translate a driver failure into a state a caller can branch on.
 *
 * Unique violations are conflicts (a reused operation key, a second confirmation
 * for the same parameters), foreign-key failures are contract violations (the
 * referenced case, proposal or company does not exist in this company), and a
 * missing record is `not_found`. Anything else is re-thrown untouched.
 */
export function translatePrismaError(
  error: unknown,
  message: string,
  details: Record<string, unknown> = {},
): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') {
      throw conflict(message, { ...details, constraint: error.meta?.target ?? null });
    }
    if (error.code === 'P2003') {
      throw contractViolation(message, { ...details, constraint: error.meta?.field_name ?? null });
    }
    if (error.code === 'P2025') {
      throw notFound(message, details);
    }
    if (error.code === 'P2010') {
      const rawCode = (error.meta as { code?: string } | undefined)?.code;
      if (rawCode === '23505') {
        throw conflict(message, { ...details, constraint: 'unique', sqlState: rawCode });
      }
      if (rawCode === '23503' || rawCode === '23514') {
        throw contractViolation(message, { ...details, sqlState: rawCode });
      }
      throw contractViolation(message, { ...details, sqlState: rawCode ?? 'unknown' });
    }
  }
  throw error;
}
