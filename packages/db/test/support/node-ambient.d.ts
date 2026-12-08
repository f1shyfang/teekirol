/**
 * Minimal ambient declarations for the Node built-ins the tests and the source use.
 *
 * The workspace owns shared manifests and the lockfile, so `@types/node` is not a
 * dependency of this package; only the shapes actually used are declared, with the
 * assertion signatures `node:assert` provides so narrowing still works.
 */

declare module 'node:crypto' {
  export function randomUUID(): string;
}

declare module 'node:fs' {
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function existsSync(path: string): boolean;
}

declare module 'node:path' {
  export function join(...parts: string[]): string;
  export function resolve(...parts: string[]): string;
}

declare module 'node:process' {
  export const env: Record<string, string | undefined>;
}

declare module 'node:test' {
  export function test(name: string, fn: () => void | Promise<void>): void;
  export function test(
    name: string,
    options: { readonly skip?: boolean | string; readonly timeout?: number },
    fn: () => void | Promise<void>,
  ): void;
}

declare module 'node:assert/strict' {
  function assert(value: unknown, message?: string): asserts value;
  namespace assert {
    function ok(value: unknown, message?: string): asserts value;
    function equal(actual: unknown, expected: unknown, message?: string): void;
    function notEqual(actual: unknown, expected: unknown, message?: string): void;
    function deepEqual(actual: unknown, expected: unknown, message?: string): void;
    function notDeepEqual(actual: unknown, expected: unknown, message?: string): void;
    function match(actual: string, pattern: RegExp, message?: string): void;
    function throws(
      fn: () => unknown,
      expected?: RegExp | string | ((error: unknown) => boolean),
      message?: string,
    ): void;
    function doesNotThrow(fn: () => unknown, message?: string): void;
    function rejects(
      fn: () => Promise<unknown>,
      expected?: RegExp | string | ((error: unknown) => boolean),
      message?: string,
    ): Promise<void>;
    function fail(message?: string): never;
  }
  export = assert;
}

/** The package compiles to CommonJS, so the module directory is available at runtime. */
declare const __dirname: string;
