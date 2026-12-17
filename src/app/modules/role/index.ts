/**
 * Public API of the role module — QA-17 staff roles and permissions.
 *
 * Other modules and infrastructure code import from here only, never from the
 * files inside this folder. HTTP routes are not exported here; they are
 * mounted by src/app/routes/index.ts.
 */
export { Role } from "./role.model";
export type { IRole } from "./role.interface";
