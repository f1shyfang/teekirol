/**
 * Minimal ambient declarations for the Node built-ins the WhatsApp channel tests use.
 *
 * `@teekirol/integrations` declares no devDependencies: shared manifests and the
 * workspace lockfile are owned centrally, so `@types/node` is not resolvable here when
 * the package is typechecked on its own. This mirrors the pattern in
 * `packages/shared-types/test/support/node-ambient.d.ts` and declares only the shapes the
 * verification actually uses.
 */

declare module 'node:fs' {
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function existsSync(path: string): boolean;
}

declare module 'node:path' {
  export function dirname(path: string): string;
  export function resolve(...parts: string[]): string;
}

declare module 'node:test' {
  function test(name: string, fn: () => void | Promise<void>): void;
  export = test;
}

declare module 'node:assert/strict' {
  function assert(value: unknown, message?: string): asserts value;
  namespace assert {
    function ok(value: unknown, message?: string): asserts value;
    function equal(actual: unknown, expected: unknown, message?: string): void;
    function notEqual(actual: unknown, expected: unknown, message?: string): void;
    function deepEqual(actual: unknown, expected: unknown, message?: string): void;
    function match(actual: string, pattern: RegExp, message?: string): void;
    function throws(fn: () => unknown, expected?: RegExp | string, message?: string): void;
    function fail(message?: string): never;
  }
  export = assert;
}

/** The package compiles to CommonJS, so the module directory is available at runtime. */
declare const __dirname: string;
