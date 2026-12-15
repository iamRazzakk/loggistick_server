/**
 * QA-15: one clean street address string, whatever built it.
 *
 * Phones' reverse geocoding gives the house number as its own "name" part,
 * so apps joined "400" + "400 Southlake Blvd" into "400, 400 Southlake Blvd".
 * This drops the repeated number and any part repeated right after itself.
 */
export const normalizeAddressText = (value: string): string => {
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return text;
  // "400, 400 Southlake Blvd" / "7201 , 7201 Stafford Park Dr" → "400 Southlake Blvd"
  const deduped = text.replace(/^(\d+[A-Za-z]?(?:-\d+)?)\s*,\s*\1\s+/, "$1 ");
  const parts = deduped.split(",").map((part) => part.trim()).filter(Boolean);
  const out: string[] = [];
  for (const part of parts) {
    const prev = out[out.length - 1];
    if (prev && prev.toLowerCase() === part.toLowerCase()) continue;
    // "400" then "400 Southlake Blvd" anywhere in the list
    if (prev && /^\d+[A-Za-z]?$/.test(prev) && part.toLowerCase().startsWith(`${prev.toLowerCase()} `)) {
      out[out.length - 1] = part;
      continue;
    }
    out.push(part);
  }
  return out.join(", ");
};
