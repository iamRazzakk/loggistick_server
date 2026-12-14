/**
 * Public API of the recentAddress module — each passenger's recent pickup /
 * drop-off addresses (newest first, no duplicates). HTTP routes are mounted
 * by src/app/routes/index.ts.
 */
export { RecentAddressServices } from "./recentAddress.service";
export type { AddressUse } from "./recentAddress.service";
