/**
 * Minimal ambient declarations for the Node built-ins these tests use.
 *
 * `@teekirol/workflow-engine` deliberately declares no devDependencies, because shared
 * manifests and the workspace lockfile are owned centrally (J). Only the shapes actually
 * used are declared, with the assertion signatures `node:assert` provides so narrowing
 * still works.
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
    function match(actual: string, pattern: RegExp, message?: string): void;
    function rejects(fn: () => Promise<unknown>, expected?: RegExp | string, message?: string): Promise<void>;
    function throws(fn: () => unknown, expected?: RegExp | string, message?: string): void;
    function fail(message?: string): never;
  }
  export = assert;
}

declare const process: {
  env: Record<string, string | undefined>;
  cwd(): string;
};

declare function setTimeout(handler: () => void, timeout?: number): unknown;
declare const console: { log(...values: unknown[]): void };
