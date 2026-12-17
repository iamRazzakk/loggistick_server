/**
 * Public API of the resetToken module — Password reset tokens.
 *
 * Other modules and infrastructure code import from here only, never from the
 * files inside this folder. If this module moves to its own service, this file
 * is the contract to replace with a client. HTTP routes are not exported here;
 * they are mounted by src/app/routes/index.ts.
 */
export { ResetToken } from "./resetToken.model";
export { issueResetToken } from "./resetToken.service";
