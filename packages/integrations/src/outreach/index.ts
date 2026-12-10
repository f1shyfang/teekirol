/**
 * The fixture outreach channel: a versioned merchant directory, a durable synthetic
 * ledger, the transport over it, the narrow reply vocabulary and the trusted callback
 * boundary.
 *
 * No external destination, no credential path and no network code lives here. The ledger
 * is the independent oracle the rehearsal compares against.
 */
export * from './ledger.js';
export * from './local-ledger.js';
export * from './synthetic-transport.js';
export * from './directory.js';
export * from './answers.js';
export * from './callback.js';
