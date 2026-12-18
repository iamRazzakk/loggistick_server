/**
 * QA-13 (client register 2026-12-14): driver documents by category.
 */

export const DOCUMENT_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "replacement_requested",
] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export const REVIEW_DECISIONS = ["approved", "rejected", "replacement_requested"] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

/** File kinds a category can accept. */
export const FILE_KINDS = ["image", "pdf"] as const;
export type FileKind = (typeof FILE_KINDS)[number];

export const EXTENSIONS_BY_KIND: Record<FileKind, string[]> = {
  image: [".jpg", ".jpeg", ".png"],
  pdf: [".pdf"],
};

export const MIME_BY_EXTENSION: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".pdf": "application/pdf",
};

/** single: one file. front_back: two required sides (e.g. a license). */
export const CATEGORY_SIDES = ["single", "front_back"] as const;
export type CategorySides = (typeof CATEGORY_SIDES)[number];

/** What happens when a required document expires (client to confirm). */
export const EXPIRED_ACTIONS = ["notify_only", "block_duty"] as const;
export type ExpiredAction = (typeof EXPIRED_ACTIONS)[number];

export const LICENSE_KEY = "drivers_license";
export const OTHER_KEY = "other";

/** QA-14 N-82: reminders 30, 15, 7 and 1 day(s) before expiry (new policies; saved ones keep theirs). */
export const DEFAULT_REMINDER_DAYS = [30, 15, 7, 1];

export const LICENSE_CLASSES = ["A", "B", "C", "D", "E", "M"] as const;

export type CategorySeed = {
  key: string;
  name: string;
  description?: string;
  required: boolean;
  expires: boolean;
  sides: CategorySides;
  allowMultiple: boolean;
  fileKinds: FileKind[];
  captureLicenseFields?: boolean;
  system?: boolean;
  order: number;
};

/** Created once when the category list is first read. */
export const DEFAULT_CATEGORIES: CategorySeed[] = [
  {
    key: LICENSE_KEY,
    name: "Driver's License",
    description: "Front and back of a valid driver's license.",
    required: true,
    expires: true,
    sides: "front_back",
    allowMultiple: false,
    fileKinds: ["image", "pdf"],
    captureLicenseFields: true,
    system: true,
    order: 0,
  },
  { key: "mvr", name: "Motor Vehicle Record (MVR)", required: false, expires: true, sides: "single", allowMultiple: false, fileKinds: ["image", "pdf"], order: 1 },
  { key: "drug_test", name: "Drug Test Results", required: false, expires: true, sides: "single", allowMultiple: false, fileKinds: ["image", "pdf"], order: 2 },
  { key: "cpr_first_aid", name: "CPR/First Aid Certification", required: false, expires: true, sides: "single", allowMultiple: true, fileKinds: ["image", "pdf"], order: 3 },
  { key: "passenger_assistance", name: "Passenger Assistance/Sensitivity Training Certification", required: false, expires: true, sides: "single", allowMultiple: true, fileKinds: ["image", "pdf"], order: 4 },
  { key: "defensive_driving", name: "Defensive Driving Certification", required: false, expires: true, sides: "single", allowMultiple: true, fileKinds: ["image", "pdf"], order: 5 },
  {
    key: OTHER_KEY,
    name: "Other Supporting Documents",
    required: false,
    expires: false,
    sides: "single",
    allowMultiple: true,
    fileKinds: ["image", "pdf"],
    system: true,
    order: 6,
  },
];

/** Driver documents are never in the public uploads folder. */
export const SECURE_UPLOAD_DIR = "secure-uploads/driver-documents";
export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;

export const DOCUMENTS_SCHEDULER_ID = "driver-documents-expiry-daily";
export const DOCUMENTS_QUEUE = "driver-documents";
export const EXPIRY_CHECK_JOB = "check-document-expiry";
/** Daily (the job is idempotent: each reminder is sent once). */
export const EXPIRY_CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
