/**
 * Public API of the broadcast_notification module — Admin broadcast notifications.
 *
 * Other modules and infrastructure code import from here only, never from the
 * files inside this folder. If this module moves to its own service, this file
 * is the contract to replace with a client. HTTP routes are not exported here;
 * they are mounted by src/app/routes/index.ts.
 */
// Nothing is shared in-process yet; the worker uses ./jobs.
export {};
