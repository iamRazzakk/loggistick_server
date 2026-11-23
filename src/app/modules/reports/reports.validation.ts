import { z } from "zod";
const reportZodSchema = z.object({
  userId: z
    .string({
      required_error: "User ID is required",
    })
    .optional(),
  reportedBy: z
    .string({
      required_error: "Reported By is required",
    })
    .optional(),
  tripId: z
    .string({
      required_error: "Trip ID is required",
    })
    .optional(),
  reason: z
    .string({
      required_error: "Reason is required",
    })
    .optional(),
  documents: z
    .string({
      required_error: "Documents is required",
    })
    .optional(),
  reportStatus: z.enum(["pending", "approved", "rejected"]).optional(),
  assignedUserId: z.string().optional(),
  internalNote: z.string().optional(),
});

const objectId = (label: string) =>
  z
    .string({ required_error: `${label} is required` })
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
      .string({ required_error: "Reason is required" })
      .trim()
      .min(1, "Reason is required")
      .max(500, "Reason must be 500 characters or fewer"),
    documents: z.string().optional(),
    reportStatus: z.enum(["pending", "approved", "rejected"]).optional(),
    assignedUserId: objectId("Assigned user").optional(),
    internalNote: z.string().trim().max(2000).optional(),
  }),
});
const updateReportZodSchema = z.object({
  body: reportZodSchema.partial(),
});

export const ReportsValidations = {
  createReportZodSchema,
  updateReportZodSchema,
};
