/**
 * Minimal ambient declarations for the Node built-ins these tests use.
 *
 * The integrations package declares no devDependencies: shared manifests and the
 * workspace lockfile are owned centrally, so `@types/node` is not resolvable here when the
 * package is typechecked or built on its own. Only the shapes actually used are declared,
 * following the same approach as `packages/shared-types/test/support/node-ambient.d.ts`.
 *
 * This file is duplicated verbatim in every test directory of this package. The package
 * build compiles all of `src` as one program, and for an ambient `declare module` body the
 * first declaration in the program wins while later ones are ignored (`skipLibCheck` hides
 * the duplicate-identifier error). Divergent copies therefore drop assertion members and
 * break the combined build, so every copy must stay identical. Keep the declarations a
 * superset of what any single suite uses.
 */

declare module 'node:fs' {
  export function readFileSync(path: string, encoding: 'utf8'): string;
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

declare module 'node:assert/strict' {
  function assert(value: unknown, message?: string): asserts value;
  namespace assert {
    function ok(value: unknown, message?: string): asserts value;
    function equal(actual: unknown, expected: unknown, message?: string): void;
    function notEqual(actual: unknown, expected: unknown, message?: string): void;
    function deepEqual(actual: unknown, expected: unknown, message?: string): void;
    function notDeepEqual(actual: unknown, expected: unknown, message?: string): void;
    function match(actual: string, pattern: RegExp, message?: string): void;
    function doesNotMatch(actual: string, pattern: RegExp, message?: string): void;
    function throws(fn: () => unknown, expected?: RegExp | string, message?: string): void;
    function doesNotThrow(fn: () => unknown, message?: string): void;
    function rejects(
      block: Promise<unknown> | (() => Promise<unknown>),
      expected?: RegExp | ((error: unknown) => boolean),
      message?: string,
    ): Promise<void>;
    function fail(message?: string): never;
  }
  export = assert;
}

/** The package compiles to CommonJS, so the module directory is available at runtime. */
declare const __dirname: string;
