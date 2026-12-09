/**
 * Minimal ambient declaration for the one Node built-in this package uses.
 *
 * The workspace owns shared manifests and the lockfile, so `@types/node` is not a
 * dependency here (the same approach @teekirol/shared-types takes for its tests).
 * Only the shape actually used is declared.
 */
declare module 'node:crypto' {
  export function randomUUID(): string;
  export function createHash(algorithm: string): {
    update(data: string, encoding?: string): { digest(encoding: string): string };
  };
}
