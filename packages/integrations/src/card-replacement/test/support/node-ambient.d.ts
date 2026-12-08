/**
 * Minimal ambient declarations for the Node built-ins used by these tests.
 *
 * The package declares no devDependencies of its own — shared manifests and the workspace
 * lockfile are owned centrally by the integration assignment — so `@types/node` is not
 * resolvable here. Only the shapes the tests use are declared, with the assertion
 * signatures that `node:assert` provides so narrowing still works.
 */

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
    function throws(fn: () => unknown, expected?: RegExp | string, message?: string): void;
    function doesNotThrow(fn: () => unknown, message?: string): void;
    function fail(message?: string): never;
  }
  export = assert;
}
