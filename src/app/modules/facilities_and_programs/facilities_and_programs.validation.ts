import { z } from "zod";
import { requiredError } from "../../../shared/zodRequired";
const FacilitiesAndProgramsZodSchema = z.object({
  name: z.string(requiredError("Name is required")),
  type: z.enum(["hospital", "clinic", "program", "nursingHome", "other"], requiredError("Type is required")),
  status: z.boolean(requiredError("Status is required")).default(true),
});

const createFacilitiesAndProgramsZodSchema = z.object({
  body: FacilitiesAndProgramsZodSchema,
});

const updateFacilitiesAndProgramsZodSchema = z.object({
  body: FacilitiesAndProgramsZodSchema.partial(),
});

export const FacilitiesAndProgramsValidations = {
  createFacilitiesAndProgramsZodSchema,
  updateFacilitiesAndProgramsZodSchema,
};
