import { Schema, model, Types } from "mongoose";
import {
  CATEGORY_SIDES,
  CategorySides,
  DEFAULT_REMINDER_DAYS,
  DOCUMENT_STATUSES,
  DocumentStatus,
  EXPIRED_ACTIONS,
  ExpiredAction,
  FILE_KINDS,
  FileKind,
} from "./driverDocuments.constants";

/** One kind of document drivers upload, set up by Admin. */
export interface IDocumentCategory {
  key: string;
  name: string;
  description?: string;
  required: boolean;
  expires: boolean;
  sides: CategorySides;
  /** More than one file of this kind (e.g. several certifications). */
  allowMultiple: boolean;
  fileKinds: FileKind[];
  /** License number / state / class are asked with the upload. */
  captureLicenseFields?: boolean;
  /** License and Other cannot be removed. */
  system?: boolean;
  order: number;
  /** Removed categories stay for the documents already uploaded. */
  archived: boolean;
  archivedAt?: Date;
  updatedBy?: Types.ObjectId;
}

const categorySchema = new Schema<IDocumentCategory>(
  {
    key: { type: String, required: true, unique: true, trim: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, trim: true, maxlength: 500 },
    required: { type: Boolean, default: false },
    expires: { type: Boolean, default: false },
    sides: { type: String, enum: CATEGORY_SIDES, default: "single" },
    allowMultiple: { type: Boolean, default: false },
    fileKinds: { type: [String], enum: FILE_KINDS, default: ["image", "pdf"] },
    captureLicenseFields: { type: Boolean, default: false },
    system: { type: Boolean, default: false },
    order: { type: Number, default: 100 },
    archived: { type: Boolean, default: false },
    archivedAt: { type: Date },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

export const DocumentCategory = model<IDocumentCategory>("DocumentCategory", categorySchema);

export type StoredFile = {
  side: "front" | "back" | "file";
  /** Relative to the secure upload folder; never served as a static file. */
  storedName: string;
  originalName: string;
  mimeType: string;
  size: number;
};

export type DocumentHistoryEntry = {
  at: Date;
  by?: Types.ObjectId | null;
  role?: string;
  action: "uploaded" | "replaced" | "approved" | "rejected" | "replacement_requested" | "reminder" | "migrated";
  note?: string;
};

/** One document of one driver. */
export interface IDriverDocument {
  driver: Types.ObjectId;
  category: Types.ObjectId;
  categoryKey: string;
  /** Name when uploaded (the category may be renamed or removed later). */
  categoryName: string;
  files: StoredFile[];
  expirationDate?: Date;
  licenseNumber?: string;
  issuingState?: string;
  licenseClass?: string;
  status: DocumentStatus;
  reviewNote?: string;
  reviewedBy?: Types.ObjectId;
  reviewedAt?: Date;
  /** Replaced by a newer upload of the same category. */
  superseded: boolean;
  supersededBy?: Types.ObjectId;
  remindersSent: string[];
  history: DocumentHistoryEntry[];
  /** Came from the old single "Upload Driving Document" list. */
  legacy?: boolean;
}

const fileSchema = new Schema<StoredFile>(
  {
    side: { type: String, enum: ["front", "back", "file"], required: true },
    storedName: { type: String, required: true },
    originalName: { type: String, required: true, maxlength: 200 },
    mimeType: { type: String, required: true },
    size: { type: Number, required: true },
  },
  { _id: false },
);

const historySchema = new Schema<DocumentHistoryEntry>(
  {
    at: { type: Date, required: true },
    by: { type: Schema.Types.ObjectId, ref: "User" },
    role: { type: String },
    action: { type: String, required: true },
    note: { type: String, maxlength: 1000 },
  },
  { _id: false },
);

const documentSchema = new Schema<IDriverDocument>(
  {
    driver: { type: Schema.Types.ObjectId, ref: "User", required: true },
    category: { type: Schema.Types.ObjectId, ref: "DocumentCategory", required: true },
    categoryKey: { type: String, required: true },
    categoryName: { type: String, required: true },
    files: { type: [fileSchema], default: [] },
    expirationDate: { type: Date },
    licenseNumber: { type: String, trim: true, maxlength: 40 },
    issuingState: { type: String, trim: true, maxlength: 40 },
    licenseClass: { type: String, trim: true, maxlength: 5 },
    status: { type: String, enum: DOCUMENT_STATUSES, default: "pending" },
    reviewNote: { type: String, maxlength: 1000 },
    reviewedBy: { type: Schema.Types.ObjectId, ref: "User" },
    reviewedAt: { type: Date },
    superseded: { type: Boolean, default: false },
    supersededBy: { type: Schema.Types.ObjectId, ref: "DriverDocument" },
    remindersSent: { type: [String], default: [] },
    history: { type: [historySchema], default: [] },
    legacy: { type: Boolean, default: false },
  },
  { timestamps: true },
);

documentSchema.index({ driver: 1, superseded: 1, categoryKey: 1 });
// Daily expiry job: approved, current documents by expiration date.
documentSchema.index({ status: 1, superseded: 1, expirationDate: 1 });

export const DriverDocument = model<IDriverDocument>("DriverDocument", documentSchema);

/** One document policy for the whole service. */
export interface IDocumentPolicy {
  key: "default";
  /** Days before expiry when the driver and Admin are reminded. */
  reminderDays: number[];
  /**
   * Approving an application needs every required document approved. Off
   * until the Driver App build with the upload sections is out, so new
   * drivers on the old app can still be approved.
   */
  requireForActivation: boolean;
  /** When a required document expires: only notify, or keep the driver off duty. */
  expiredAction: ExpiredAction;
  updatedBy?: Types.ObjectId;
}

const policySchema = new Schema<IDocumentPolicy>(
  {
    key: { type: String, default: "default", unique: true },
    reminderDays: { type: [Number], default: DEFAULT_REMINDER_DAYS },
    requireForActivation: { type: Boolean, default: false },
    expiredAction: { type: String, enum: EXPIRED_ACTIONS, default: "notify_only" },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

export const DocumentPolicy = model<IDocumentPolicy>("DocumentPolicy", policySchema);
