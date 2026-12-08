/**
 * Minimal ambient declarations for the Node built-ins the email channel tests use.
 *
 * This package declares no devDependencies: shared manifests and the workspace lockfile are
 * owned centrally, so `@types/node` is not resolvable here when the package is typechecked on
 * its own. Only the shapes actually used are declared, with the assertion signatures that
 * `node:assert` provides so narrowing still works.
 *
 * Delete this file once `@types/node` is added to `packages/integrations`, otherwise the
 * declarations below collide with the real ones.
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
    function doesNotMatch(actual: string, pattern: RegExp, message?: string): void;
    function throws(fn: () => unknown, expected?: RegExp | string, message?: string): void;
    function fail(message?: string): never;
  }
  export = assert;
}
