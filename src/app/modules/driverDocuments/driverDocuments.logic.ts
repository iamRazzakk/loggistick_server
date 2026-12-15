/**
 * Pure rules for driver documents (no database): what an upload must carry,
 * when a driver may replace a document, what still blocks an application,
 * and which expiry reminder is due.
 */
import path from "path";
import {
  CategorySides,
  DocumentStatus,
  EXTENSIONS_BY_KIND,
  FileKind,
  LICENSE_CLASSES,
} from "./driverDocuments.constants";

const DAY_MS = 24 * 60 * 60 * 1000;

export type CategoryLike = {
  _id?: unknown;
  key: string;
  name: string;
  required: boolean;
  expires: boolean;
  sides: CategorySides;
  allowMultiple: boolean;
  fileKinds: FileKind[];
  captureLicenseFields?: boolean;
  archived?: boolean;
};

export type DocumentLike = {
  _id?: unknown;
  categoryKey: string;
  status: DocumentStatus;
  expirationDate?: Date | string | null;
  superseded?: boolean;
  remindersSent?: string[];
};

export type UploadFile = { side: "front" | "back" | "file"; originalname: string };

export type UploadInput = {
  files: UploadFile[];
  expirationDate?: unknown;
  licenseNumber?: unknown;
  issuingState?: unknown;
  licenseClass?: unknown;
};

/** 2026-03-07 → "03/07/2026" (the client's format everywhere). */
export const formatUsDate = (value?: Date | string | null): string => {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  return `${mm}/${dd}/${date.getUTCFullYear()}`;
};

/**
 * "03/07/2026" (MM/DD/YYYY) or "2026-03-07" → that day at 00:00 UTC.
 * Returns null when it is not a real calendar date.
 */
export const parseDocumentDate = (value: unknown): Date | null => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== "string") return null;
  const text = value.trim();
  let y: number, m: number, d: number;
  let match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  if (match) {
    [m, d, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else {
    match = /^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/.exec(text);
    if (!match) return null;
    [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  }
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    return null;
  }
  return date;
};

const cleanText = (value: unknown, max: number) =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

/** Whole days from today (UTC) to the expiration day; negative once past. */
export const daysUntil = (expiration: Date | string, now = Date.now()) => {
  const end = new Date(expiration).getTime();
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  return Math.floor((end - today) / DAY_MS);
};

/** Expired from the day after the expiration date. */
export const isExpired = (doc: DocumentLike, now = Date.now()) =>
  Boolean(doc.expirationDate) && daysUntil(doc.expirationDate as Date, now) < 0;

export type ValidatedUpload = {
  expirationDate?: Date;
  licenseNumber?: string;
  issuingState?: string;
  licenseClass?: string;
};

/**
 * Checks one upload against its category. Throws a list of problems the
 * driver can fix (all of them at once, not one per try).
 */
export const validateUpload = (
  category: CategoryLike,
  input: UploadInput,
  now = Date.now(),
): { errors: string[]; value: ValidatedUpload } => {
  const errors: string[] = [];
  const sides = input.files.map((file) => file.side);

  if (category.sides === "front_back") {
    if (!sides.includes("front")) errors.push(`${category.name}: the front side is required`);
    if (!sides.includes("back")) errors.push(`${category.name}: the back side is required`);
    if (sides.filter((s) => s === "front").length > 1 || sides.filter((s) => s === "back").length > 1) {
      errors.push(`${category.name}: upload one front and one back`);
    }
    if (sides.includes("file")) errors.push(`${category.name}: upload the front and back sides`);
  } else if (sides.length !== 1 || sides[0] !== "file") {
    errors.push(`${category.name}: upload one file`);
  }

  const allowed = category.fileKinds.flatMap((kind) => EXTENSIONS_BY_KIND[kind] ?? []);
  for (const file of input.files) {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!allowed.includes(ext)) {
      errors.push(`${file.originalname}: allowed file types are ${allowed.join(", ")}`);
    }
  }

  const value: ValidatedUpload = {};
  const rawDate = input.expirationDate;
  const hasDate = typeof rawDate === "string" ? rawDate.trim() !== "" : rawDate != null;
  if (category.expires) {
    const date = parseDocumentDate(rawDate);
    if (!hasDate) errors.push(`${category.name}: the expiration date is required`);
    else if (!date) errors.push(`${category.name}: use MM/DD/YYYY for the expiration date`);
    else if (daysUntil(date, now) < 0) errors.push(`${category.name}: this document has already expired`);
    else value.expirationDate = date;
  } else if (hasDate) {
    const date = parseDocumentDate(rawDate);
    if (!date) errors.push(`${category.name}: use MM/DD/YYYY for the expiration date`);
    else value.expirationDate = date;
  }

  if (category.captureLicenseFields) {
    const licenseNumber = cleanText(input.licenseNumber, 40);
    const issuingState = cleanText(input.issuingState, 40);
    const licenseClass = cleanText(input.licenseClass, 5).toUpperCase();
    if (!licenseNumber) errors.push("License number is required");
    if (!issuingState) errors.push("Issuing state is required");
    if (!licenseClass) errors.push("License class is required");
    else if (!(LICENSE_CLASSES as readonly string[]).includes(licenseClass)) {
      errors.push(`License class must be one of ${LICENSE_CLASSES.join(", ")}`);
    }
    Object.assign(value, { licenseNumber, issuingState, licenseClass });
  }

  return { errors, value };
};

/** Documents still in use (a replaced one stays for the audit, superseded). */
export const currentDocuments = <T extends DocumentLike>(docs: T[]) =>
  docs.filter((doc) => !doc.superseded);

/**
 * May the driver upload to this category now? Multiple-file categories
 * always accept another. Otherwise the driver replaces a document that is
 * waiting, rejected or asked for again, or renews one that is close to
 * expiry. An approved, valid document is changed only after staff ask.
 */
export const uploadBlockReason = (
  category: CategoryLike,
  current: DocumentLike[],
  reminderDays: number[],
  now = Date.now(),
): string | null => {
  if (category.archived) return `${category.name} is no longer collected`;
  if (category.allowMultiple) return null;
  const existing = current.find((doc) => doc.categoryKey === category.key);
  if (!existing || existing.status !== "approved") return null;
  const window = Math.max(0, ...reminderDays);
  if (existing.expirationDate && daysUntil(existing.expirationDate, now) <= window) return null;
  return `${category.name} is already approved. Staff must request a replacement before you upload a new one.`;
};

export type Requirement = {
  key: string;
  name: string;
  problem: "missing" | "waiting_review" | "rejected" | "replacement_requested" | "expired";
};

const problemOf = (docs: DocumentLike[], now: number): Requirement["problem"] | null => {
  if (!docs.length) return "missing";
  if (docs.some((doc) => doc.status === "approved" && !isExpired(doc, now))) return null;
  if (docs.some((doc) => doc.status === "approved")) return "expired";
  if (docs.some((doc) => doc.status === "pending")) return "waiting_review";
  if (docs.some((doc) => doc.status === "replacement_requested")) return "replacement_requested";
  return "rejected";
};

/** Required categories without an approved, unexpired document. */
export const unmetRequirements = (
  categories: CategoryLike[],
  docs: DocumentLike[],
  now = Date.now(),
): Requirement[] => {
  const current = currentDocuments(docs);
  return categories
    .filter((category) => category.required && !category.archived)
    .flatMap((category) => {
      const problem = problemOf(
        current.filter((doc) => doc.categoryKey === category.key),
        now,
      );
      return problem ? [{ key: category.key, name: category.name, problem }] : [];
    });
};

/**
 * What stops a driver from sending the application: a required category
 * with nothing uploaded (or only a rejected / asked-again document).
 */
export const submissionBlockers = (categories: CategoryLike[], docs: DocumentLike[]) =>
  unmetRequirements(categories, docs).filter(
    (req) => req.problem === "missing" || req.problem === "rejected" || req.problem === "replacement_requested",
  );

/**
 * The expiry reminder to send now, if any: "expired" once it is past, else
 * the most urgent threshold reached (30 / 14 / 7 …) not sent yet. `mark`
 * also lists the larger thresholds, so a late first run sends one message.
 */
export const dueReminder = (
  doc: DocumentLike,
  reminderDays: number[],
  now = Date.now(),
): { key: string; mark: string[]; daysLeft: number } | null => {
  if (!doc.expirationDate || doc.superseded || doc.status !== "approved") return null;
  const sent = new Set(doc.remindersSent ?? []);
  const daysLeft = daysUntil(doc.expirationDate, now);
  if (daysLeft < 0) {
    return sent.has("expired") ? null : { key: "expired", mark: ["expired"], daysLeft };
  }
  const reached = [...new Set(reminderDays)]
    .filter((d) => Number.isFinite(d) && d >= 0 && daysLeft <= d)
    .sort((a, b) => a - b);
  if (!reached.length || sent.has(String(reached[0]))) return null;
  return { key: String(reached[0]), mark: reached.map(String), daysLeft };
};

/** "30, 14, 7" / [30,14,7] → [30, 14, 7]; whole days 1–365, unique, descending. */
export const normalizeReminderDays = (value: unknown): number[] | null => {
  const list = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\s,]+/).filter(Boolean)
      : null;
  if (!list) return null;
  const days = list.map(Number);
  if (days.some((d) => !Number.isInteger(d) || d < 1 || d > 365)) return null;
  return [...new Set(days)].sort((a, b) => b - a).slice(0, 6);
};

/** Category key from a name: "Drug Test Results" → "drug_test_results". */
export const categoryKeyOf = (name: string) =>
  name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
