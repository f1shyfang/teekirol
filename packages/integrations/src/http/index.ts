/**
 * HTTP transport helpers shared by the independent channel packages.
 *
 * `callback-body` is the one bounded reader every deployed callback entry point uses: it
 * decides the size and encoding of the original bytes before any parse or decode, so a
 * signature is only ever checked against the bytes the provider sent.
 */

export * from './callback-body.js';
