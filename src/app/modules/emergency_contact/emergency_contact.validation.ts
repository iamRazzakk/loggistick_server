import { z } from "zod";
import { EMERGENCY_RELATIONSHIPS } from "./emergency_contact.constants";
import { requiredError } from "../../../shared/zodRequired";

const emergencyContactZodSchema = z.object({
  name: z.string(requiredError("Name is required")).min(1),
  relationship: z.enum(EMERGENCY_RELATIONSHIPS, requiredError("Relationship is required")),
  contactNumber: z
    .string(requiredError("Contact number is required"))
    .min(1),
});

const createEmergencyContactZodSchema = z.object({
  body: emergencyContactZodSchema,
});

export const EmergencyContactValidations = {
  createEmergencyContactZodSchema,
};
