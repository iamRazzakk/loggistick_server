/**
 * Mongo filter for "LOGISS-D06685", "#D06685" or "d06685" (the end of the id)
 * against an ObjectId field. Null when the text is not a trip number.
 */
export const tripNumberFilter = (value: unknown, field = "_id"): Record<string, unknown> | null => {
  const term = String(value ?? "").trim().replace(/^#/, "").replace(/^LOGISS-?/i, "").trim();
  if (!/^[0-9a-f]{4,24}$/i.test(term)) return null;
  return {
    $expr: {
      $regexMatch: { input: { $toString: `$${field}` }, regex: `${term.toLowerCase()}$` },
    },
  };
};
