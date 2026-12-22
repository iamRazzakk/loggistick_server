/**
 * Version stamp of the cached staff recipient lists (see staffRecipients.ts).
 * Kept in its own file with no imports, so the permission / data scope
 * helpers can clear it without an import cycle.
 */
let version = 0;

export const staffRecipientsVersion = () => version;

/** A role, permission, data scope or ban changed: rebuild the lists on next use. */
export const invalidateStaffRecipients = (): void => {
  version += 1;
};
