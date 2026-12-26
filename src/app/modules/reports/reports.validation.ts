import { z } from "zod";
import { requiredError } from "../../../shared/zodRequired";
import { REPORT_CATEGORIES, REPORT_SEVERITIES } from "./reports.interface";
const detailFields = {
  category: z.enum(REPORT_CATEGORIES).optional(),
  severity: z.enum(REPORT_SEVERITIES).optional(),
  occurredAt: z.coerce
    .date({ error: "Enter a valid date and time" })
    .refine((d) => d.getTime() <= Date.now() + 5 * 60_000, "The incident time can't be in the future")
    .optional(),
  evidence: z.string().trim().max(2000).optional(),
  outcome: z.string().trim().max(2000).optional(),
};

const reportZodSchema = z.object({
  userId: z
    .string(requiredError("User ID is required"))
    .optional(),
  reportedBy: z
    .string(requiredError("Reported By is required"))
    .optional(),
  tripId: z
    .string(requiredError("Trip ID is required"))
    .optional(),
  reason: z
    .string(requiredError("Reason is required"))
    .optional(),
  documents: z
    .string(requiredError("Documents is required"))
    .optional(),
  reportStatus: z.enum(["pending", "approved", "rejected"]).optional(),
  assignedUserId: z.string().optional(),
  internalNote: z.string().optional(),
  ...detailFields,
});

const objectId = (label: string) =>
  z
    .string(requiredError(`${label} is required`))
    .trim()
    .regex(/^[a-f\d]{24}$/i, `${label} must be a valid id`);

// The model requires userId, tripId and reason; validate them up front so the
// client gets a clear 400 instead of a database error. `reportedBy` is always
// taken from the logged-in user, so it is not accepted from the body.
const createReportZodSchema = z.object({
  body: z.object({
    userId: objectId("Reported user"),
    tripId: objectId("Trip"),
    reason: z
      .string(requiredError("Reason is required"))
      .trim()
      .min(1, "Reason is required")
      .max(500, "Reason must be 500 characters or fewer"),
    documents: z.string().optional(),
    reportStatus: z.enum(["pending", "approved", "rejected"]).optional(),
    assignedUserId: objectId("Assigned user").optional(),
    internalNote: z.string().trim().max(2000).optional(),
    ...detailFields,
  }),
});
const updateReportZodSchema = z.object({
  body: reportZodSchema.partial(),
});

export const ReportsValidations = {
  createReportZodSchema,
  updateReportZodSchema,
};
