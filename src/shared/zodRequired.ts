/**
 * Zod 4 dropped `required_error`. This keeps the old behaviour: a missing
 * value gets "X is required"; any other problem (wrong type, too short...)
 * keeps Zod's own message.
 *
 *   z.string(requiredError("Email is required"))
 */
export const requiredError = (message: string) => ({
  error: (issue: { input?: unknown }) => (issue.input === undefined ? message : undefined),
});
