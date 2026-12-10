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

declare module 'node:process' {
  export const env: Record<string, string | undefined>;
  export const argv: readonly string[];
  export const stdout: { write(chunk: string): unknown };
  export const stderr: { write(chunk: string): unknown };
  export const exitCode: number | undefined;
  const process: {
    readonly env: Record<string, string | undefined>;
    readonly argv: readonly string[];
    readonly stdout: { write(chunk: string): unknown };
    readonly stderr: { write(chunk: string): unknown };
    exitCode: number | undefined;
  };
  export default process;
}
