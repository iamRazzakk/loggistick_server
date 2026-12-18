import ExcelJS from "exceljs";
import { EligibilityStatus } from "./riderEligibility.model";

/** Fields a referral-list column can fill. */
export const ELIGIBILITY_FIELDS = [
  "authorizationId",
  "firstName",
  "lastName",
  "fullName",
  "dateOfBirth",
  "phone",
  "email",
  "address",
  "status",
  "validFrom",
  "validTo",
  "notes",
] as const;
export type EligibilityField = (typeof ELIGIBILITY_FIELDS)[number];

/** Header spellings seen on referral lists (compared without case/spaces/punctuation). */
const HEADER_SYNONYMS: Record<EligibilityField, string[]> = {
  authorizationId: [
    "authorizationid", "authorization", "authid", "authorizationnumber",
    "authorizationno", "authno", "authnumber", "referralid", "referralnumber",
    "memberid", "clientid", "participantid", "eligibilityid",
  ],
  firstName: ["firstname", "first", "givenname", "fname"],
  lastName: ["lastname", "last", "surname", "familyname", "lname"],
  fullName: ["name", "fullname", "passengername", "ridername", "clientname", "participantname"],
  dateOfBirth: ["dateofbirth", "dob", "birthdate", "birthday", "dateofbirthmmddyyyy"],
  phone: ["phone", "phonenumber", "contact", "contactnumber", "mobile", "cell", "telephone", "tel"],
  email: ["email", "emailaddress", "mail"],
  address: ["address", "homeaddress", "streetaddress", "residentialaddress"],
  status: [
    "status", "eligibilitystatus", "authorizationstatus", "eligibility", "eligible",
    "authstatus", "memberstatus", "enrollmentstatus", "referralstatus",
  ],
  validFrom: [
    "validfrom", "startdate", "effectivedate", "effectivefrom", "authorizationstart",
    "authorizationstartdate", "eligibilitystart", "approvaldate", "approveddate",
  ],
  validTo: [
    "validto", "enddate", "expirationdate", "expirydate", "expires", "expiration",
    "authorizationend", "authorizationenddate", "eligibilityend", "validthrough", "effectiveto",
  ],
  notes: ["notes", "note", "comments", "comment", "remarks"],
};

export const normalizeHeader = (h: unknown) =>
  String(h ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

export const authorizationKeyOf = (id: unknown) =>
  String(id ?? "").trim().toUpperCase().replace(/\s+/g, "");

export const nameKeyOf = (name: unknown) =>
  String(name ?? "").trim().toLowerCase().replace(/[^a-z]/g, "");

/**
 * Same phone format as rider accounts (E.164): a 10-digit US number gets +1,
 * "1 202 555 0123" becomes +12025550123. Anything else is left as typed.
 */
export const normalizePhone = (value: unknown) => {
  const raw = String(value ?? "").trim();
  if (!raw || !/^\+?[\d\s\-().]+$/.test(raw)) return raw;
  const digits = raw.replace(/\D/g, "");
  if (raw.startsWith("+")) return `+${digits}`;
  if (digits.startsWith("00")) return `+${digits.slice(2)}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return digits;
};

/** Last 10 digits: compares "+1 202-555-0123" with "2025550123". */
export const phoneKeyOf = (value: unknown) =>
  String(value ?? "").replace(/\D/g, "").slice(-10);

/** Column index → field, from the header row (+ optional manual mapping). */
export const mapHeaders = (
  headers: string[],
  manual?: Partial<Record<EligibilityField, string>>,
) => {
  const map = new Map<number, EligibilityField>();
  const taken = new Set<EligibilityField>();
  const normalized = headers.map(normalizeHeader);
  if (manual) {
    for (const [field, header] of Object.entries(manual)) {
      if (!header || !ELIGIBILITY_FIELDS.includes(field as EligibilityField)) continue;
      const idx = normalized.indexOf(normalizeHeader(header));
      if (idx >= 0) {
        map.set(idx, field as EligibilityField);
        taken.add(field as EligibilityField);
      }
    }
  }
  normalized.forEach((h, idx) => {
    if (!h || map.has(idx)) return;
    for (const field of ELIGIBILITY_FIELDS) {
      if (taken.has(field)) continue;
      if (HEADER_SYNONYMS[field].includes(h)) {
        map.set(idx, field);
        taken.add(field);
        return;
      }
    }
  });
  return map;
};

/** RFC 4180 CSV (quotes, "" escapes, CRLF), first line = headers. */
export const parseCsv = (text: string): string[][] => {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
};

const pad = (n: number) => String(n).padStart(2, "0");
const isRealDate = (y: number, m: number, d: number) => {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

/**
 * Referral-list date → "YYYY-MM-DD". US order (MM/DD/YYYY) for slashes,
 * ISO as is, Excel dates and serial numbers. "" for empty, null for invalid.
 */
export const parseUsDate = (value: unknown): string | null => {
  if (value == null || value === "") return "";
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}`;
  }
  if (typeof value === "number" && value > 0 && value < 100000) {
    // Excel serial date (1900 system).
    const dt = new Date(Date.UTC(1899, 11, 30) + Math.round(value) * 86400000);
    return parseUsDate(dt);
  }
  const s = String(value).trim();
  if (!s) return "";
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    return isRealDate(y, mo, d) ? `${y}-${pad(mo)}-${pad(d)}` : null;
  }
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/);
  if (m) {
    const mo = Number(m[1]);
    const d = Number(m[2]);
    let y = Number(m[3]);
    if (m[3].length === 2) y += y > 30 ? 1900 : 2000;
    return isRealDate(y, mo, d) ? `${y}-${pad(mo)}-${pad(d)}` : null;
  }
  return null;
};

/** Status cell → status ("" = not given). null = not understood. */
export const parseStatus = (value: unknown): EligibilityStatus | "" | null => {
  const s = normalizeHeader(value);
  if (!s) return "";
  if (["active", "approved", "eligible", "valid", "yes", "open", "current"].includes(s)) return "active";
  if (["suspended", "suspend", "onhold", "hold", "paused"].includes(s)) return "suspended";
  if (["revoked", "revoke", "terminated", "cancelled", "canceled", "inactive", "denied", "closed", "no"].includes(s))
    return "revoked";
  if (["expired", "expire"].includes(s)) return "expired";
  return null;
};

const cellText = (value: unknown): unknown => {
  if (value == null) return "";
  if (value instanceof Date || typeof value === "number") return value;
  if (typeof value === "object") {
    const v = value as { text?: unknown; result?: unknown; richText?: { text: string }[]; hyperlink?: string };
    if (Array.isArray(v.richText)) return v.richText.map((r) => r.text).join("");
    if (v.text != null) return String(v.text);
    if (v.result != null) return cellText(v.result);
    if (v.hyperlink) return v.hyperlink.replace(/^mailto:/, "");
  }
  return String(value);
};

/** Reads the first sheet of an .xlsx, or a .csv, into raw rows (row 1 = headers). */
export const readSheet = async (
  buffer: Buffer,
  filename: string,
): Promise<unknown[][]> => {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".csv") || lower.endsWith(".txt")) {
    return parseCsv(buffer.toString("utf8"));
  }
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as unknown as ArrayBuffer);
  const ws = wb.worksheets[0];
  if (!ws) return [];
  const rows: unknown[][] = [];
  ws.eachRow({ includeEmpty: false }, (r) => {
    const values = (r.values as unknown[]).slice(1).map(cellText);
    if (values.some((v) => String(v ?? "").trim() !== "")) rows.push(values);
  });
  return rows;
};

export type ParsedRow = {
  row: number;
  authorizationId: string;
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  phone: string;
  email: string;
  address: string;
  status: EligibilityStatus | "";
  validFrom: string;
  validTo: string;
  notes: string;
  errors: string[];
};

const str = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);

/** Raw rows → typed rows with per-row errors (nothing saved here). */
export const toParsedRows = (
  raw: unknown[][],
  manual?: Partial<Record<EligibilityField, string>>,
) => {
  const [headerRow = [], ...body] = raw;
  const headers = headerRow.map((h) => String(h ?? ""));
  const map = mapHeaders(headers, manual);
  const mapped: Partial<Record<EligibilityField, string>> = {};
  map.forEach((field, idx) => {
    mapped[field] = headers[idx];
  });
  const missingColumns: string[] = [];
  if (!mapped.authorizationId) missingColumns.push("Authorization ID");
  if (!mapped.lastName && !mapped.fullName) missingColumns.push("Last Name");

  const rows: ParsedRow[] = body.map((cells, i) => {
    const get = (field: EligibilityField) => {
      for (const [idx, f] of map) if (f === field) return cells[idx];
      return undefined;
    };
    const errors: string[] = [];
    let firstName = str(get("firstName"), 100);
    let lastName = str(get("lastName"), 100);
    const full = str(get("fullName"), 200);
    if (full && (!firstName || !lastName)) {
      // "Last, First" or "First Middle Last"
      if (full.includes(",")) {
        const [l, f] = full.split(",").map((p) => p.trim());
        lastName ||= l;
        firstName ||= f;
      } else {
        const parts = full.split(/\s+/);
        lastName ||= parts.length > 1 ? parts[parts.length - 1] : parts[0];
        firstName ||= parts.length > 1 ? parts.slice(0, -1).join(" ") : "";
      }
    }
    const authorizationId = str(get("authorizationId"), 100);
    if (!authorizationId) errors.push("Authorization ID is missing");
    if (!lastName) errors.push("Last name is missing");
    const dob = parseUsDate(get("dateOfBirth"));
    if (dob === null) errors.push("Date of birth is not a valid date (use MM/DD/YYYY)");
    const validFrom = parseUsDate(get("validFrom"));
    if (validFrom === null) errors.push("Start date is not a valid date (use MM/DD/YYYY)");
    const validTo = parseUsDate(get("validTo"));
    if (validTo === null) errors.push("End date is not a valid date (use MM/DD/YYYY)");
    if (validFrom && validTo && validFrom > validTo) errors.push("Start date is after the end date");
    const status = parseStatus(get("status"));
    if (status === null) errors.push(`Status "${str(get("status"), 40)}" is not understood (use Active, Suspended, Revoked or Expired)`);
    const email = str(get("email"), 200).toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push("Email is not valid");
    return {
      row: i + 2,
      authorizationId,
      firstName,
      lastName,
      dateOfBirth: dob || "",
      phone: normalizePhone(str(get("phone"), 40)),
      email,
      address: str(get("address"), 300),
      status: status || "",
      validFrom: validFrom || "",
      validTo: validTo || "",
      notes: str(get("notes"), 1000),
      errors,
    };
  });
  return { headers, mapped, missingColumns, rows };
};
