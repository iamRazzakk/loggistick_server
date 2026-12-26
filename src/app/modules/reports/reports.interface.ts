import { Model, Types } from "mongoose";

export const REPORT_CATEGORIES = ["safety", "complaint", "conduct", "vehicle", "medical", "other"] as const;
export const REPORT_SEVERITIES = ["low", "medium", "high"] as const;

export type IReports = {
  category?: (typeof REPORT_CATEGORIES)[number];
  severity?: (typeof REPORT_SEVERITIES)[number];
  occurredAt?: Date;
  evidence?: string;
  outcome?: string;
  respondBy?: Date;
  userId?: Types.ObjectId;
  reportStatus: "pending" | "approved" | "rejected";
  documents: string;
  reportedBy: Types.ObjectId;
  tripId?: Types.ObjectId;
  assignedUserId?: Types.ObjectId;
  internalNote?: string;
  reason: string;
};

export type ReportsModel = Model<IReports>;
