import { z } from "zod";
import { checkValidID } from "../../../shared/checkValidID";
import { requiredError } from "../../../shared/zodRequired";

const FundingSourcesZodSchema = z.object({
  name: z.string(requiredError("Name is required")),
  type: z.enum(
    ["government", "county", "municipal", "facility", "private", "other"],
    requiredError("Type is required"),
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
  status: z.boolean(requiredError("Status is required")).default(true),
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
};
