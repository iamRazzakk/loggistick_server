/**
 * Public API of the serviceAndTariff module — Counties (tariffs, geofences), mobility types and payers.
 *
 * Other modules and infrastructure code import from here only, never from the
 * files inside this folder. If this module moves to its own service, this file
 * is the contract to replace with a client. HTTP routes are not exported here;
 * they are mounted by src/app/routes/index.ts.
 */
export { County } from "./counties/counties.model";
export { Payers } from "./payers/payers.model";
export { Mobility } from "./mobility/mobility.model";
export type { ICounty } from "./counties/counties.interface";
export { countyPointGeoFilter } from "./counties/counties.geofence.utils";
export { deactivateCountiesOfFundingSource } from "./counties/counties.service";
