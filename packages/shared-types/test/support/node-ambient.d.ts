/**
 * Minimal ambient declarations for the Node built-ins used by fixture verification.
 *
 * This package intentionally declares no devDependencies: shared manifests and the
 * workspace lockfile are owned centrally, so `@types/node` is not resolvable here when
 * the package is typechecked on its own. Only the shapes actually used are declared,
 * with the assertion signatures that `node:assert` provides so narrowing still works.
 */

declare module 'node:fs' {
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function readdirSync(path: string): string[];
  export function existsSync(path: string): boolean;
}

declare module 'node:path' {
  export function join(...parts: string[]): string;
  export function resolve(...parts: string[]): string;
  export function dirname(path: string): string;
}

declare module 'node:test' {
  function test(name: string, fn: () => void | Promise<void>): void;
  export = test;
}

declare module 'node:crypto' {
  interface Hash {
    update(data: string, inputEncoding?: 'utf8'): Hash;
    digest(encoding: 'hex'): string;
  }
  export function createHash(algorithm: string): Hash;
}

declare module 'node:child_process' {
  interface SpawnSyncResult {
    status: number | null;
    stdout: string;
    stderr: string;
  }
  export function spawnSync(
    command: string,
    args: readonly string[],
    options: { input?: string; encoding?: 'utf8' },
  ): SpawnSyncResult;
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
