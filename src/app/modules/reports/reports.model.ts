import { Schema, model } from "mongoose";
import { IReports, REPORT_CATEGORIES, REPORT_SEVERITIES, ReportsModel } from "./reports.interface";

const reportsSchema = new Schema<IReports, ReportsModel>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    reportStatus: {
      type: String,
      enum: ["pending", "approved", "rejected"],
      default: "pending",
    },
    documents: {
      type: String,
      required: false,
    },
    reportedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    tripId: {
      type: Schema.Types.ObjectId,
      ref: "Booking",
      required: true,
    },
    reason: {
      type: String,
      required: true,
    },
    assignedUserId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: false,
    },
    internalNote: {
      type: String,
      required: false,
    },
    // QA 25 Dec 2026: structured incident details (all optional; reports filed
    // from the apps keep sending only a reason).
    category: { type: String, enum: REPORT_CATEGORIES, required: false },
    severity: { type: String, enum: REPORT_SEVERITIES, required: false },
    /** When it happened, not when it was filed. */
    occurredAt: { type: Date, required: false },
    evidence: { type: String, required: false },
    outcome: { type: String, required: false },
    /** When the funding source's response deadline passes (set when filed). */
    respondBy: { type: Date, required: false },
  },
  { timestamps: true },
);
reportsSchema.index({ userId: 1, reportedBy: 1 });
export const Reports = model<IReports, ReportsModel>("Reports", reportsSchema);
