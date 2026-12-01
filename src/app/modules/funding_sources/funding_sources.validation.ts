import { z } from "zod";
import { checkValidID } from "../../../shared/checkValidID";

const FundingSourcesZodSchema = z.object({
  name: z.string({ required_error: "Name is required" }),
  type: z.enum(
    ["government", "county", "municipal", "facility", "private", "other"],
    { required_error: "Type is required" },
  ),
  programName: z.string().optional(),
  description: z.string().optional(),
  effectiveFrom: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
  effectiveUntil: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
  defaultCountyId: checkValidID("Valid defaultCountyId is required")
    .nullable()
    .optional(),
  isFullyCovered: z.boolean().optional(),
  status: z.boolean({ required_error: "Status is required" }).default(true),
});

const authorizationCodesZodSchema = z.object({
  params: z.object({ id: checkValidID("Valid funding source id is required") }),
  body: z
    .object({
      codes: z
        .array(z.string().trim().max(64), {
          required_error: "codes is required",
        })
        .min(1, "Add at least one authorization ID")
        .max(5000, "At most 5000 authorization IDs per request"),
      expiresAt: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .nullable()
        .optional(),
      note: z.string().trim().max(500).optional(),
    })
    .strict(),
});

const updateAuthorizationZodSchema = z.object({
  params: z.object({
    id: checkValidID("Valid funding source id is required"),
    authId: checkValidID("Valid authorization id is required"),
  }),
  body: z
    .object({
      status: z.enum(["active", "revoked"]).optional(),
      note: z.string().trim().max(500).optional(),
      expiresAt: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .nullable()
        .optional(),
    })
    .strict(),
});

const createFundingSourcesZodSchema = z.object({
  body: FundingSourcesZodSchema,
});

const updateFundingSourcesZodSchema = z.object({
  body: FundingSourcesZodSchema.partial(),
});

export const FundingSourcesValidations = {
  createFundingSourcesZodSchema,
  updateFundingSourcesZodSchema,
  authorizationCodesZodSchema,
  updateAuthorizationZodSchema,
};
