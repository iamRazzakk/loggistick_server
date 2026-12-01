/**
 * Public API of the vehicle module — Vehicles.
 *
 * Other modules and infrastructure code import from here only, never from the
 * files inside this folder. If this module moves to its own service, this file
 * is the contract to replace with a client. HTTP routes are not exported here;
 * they are mounted by src/app/routes/index.ts.
 */
export { Vehicle } from "./vehicle.model";
