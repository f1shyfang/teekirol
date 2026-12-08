/**
 * External service adapters and webhook verification live here.
 *
 * The adapter families are published as package subpaths — `./booking`, `./refund`,
 * `./card-replacement` and `./channels/{email,sms,voice,whatsapp}` — instead of being
 * re-exported from this entry. The channel barrels export colliding names (`FIXTURE_SECRET`,
 * `FIXTURE_COMPANY_ID`, `InMemoryDeliveryRepository`, `signCallbackBody`), so re-exporting them
 * all from here is a compile error (TS2308), and resolving it means choosing one channel's
 * declaration over another's for names that are not interchangeable. Add a family by adding an
 * entry to `exports` in `package.json` and importing the subpath; booking is still re-exported
 * here for the paths that read the package root.
 */
export * from './booking/index.js';
