import { z } from "zod";
import { requiredError } from "../../../shared/zodRequired";

const objectId = z
  .string()
  .trim()
  .regex(/^[a-f\d]{24}$/i, "Must be a valid id");

const homeAddressSchema = z.object({
  address: z.string().trim().min(1, "Home address is required").max(300),
  coordinates: z
    .tuple([
      z.number().min(-180).max(180), // longitude
      z.number().min(-90).max(90), // latitude
    ])
    .optional(),
});

// Admin/dispatcher creates a rider (role USER). Role, password and
// verification are set by the server, so they are not accepted here.
const createRiderZodSchema = z.object({
  body: z.object({
    firstName: z
      .string(requiredError("First name is required"))
      .trim()
      .min(1, "First name is required")
      .max(60),
    middleName: z.string().trim().max(60).optional(),
    lastName: z
      .string(requiredError("Last name is required"))
      .trim()
      .min(1, "Last name is required")
      .max(60),
    email: z
      .string(requiredError("Email is required"))
      .trim()
      .email("Invalid email address"),
    contact: z
      .string(requiredError("Contact is required"))
      .trim()
      .min(1, "Contact is required"),
    dateOfBirth: z
      .string()
      .trim()
      .refine((v) => !Number.isNaN(Date.parse(v)), "Invalid date of birth")
      .refine(
        (v) => new Date(v) < new Date(),
        "Date of birth must be in the past",
      )
      .optional(),
    authorizationID: z.string().trim().max(100).optional(),
    location: z.string().trim().max(300).optional(),
    homeAddress: homeAddressSchema.optional(),
    county: objectId.optional(),
    isCoPayExempt: z.boolean().optional(),
  }),
});

const updateCoPayExemptZodSchema = z.object({
  params: z.object({ id: objectId }),
  body: z.object({
    isCoPayExempt: z.boolean(requiredError("isCoPayExempt is required")),
  }),
});

// Staff edits a rider (QA-01/02 Rev4). Email stays the sign-in identity and
// is not changed here.
const updateRiderZodSchema = z.object({
  params: z.object({ id: objectId }),
  body: z
    .object({
      firstName: z.string().trim().min(1, "First name is required").max(60).optional(),
      middleName: z.string().trim().max(60).optional(),
      lastName: z.string().trim().min(1, "Last name is required").max(60).optional(),
      contact: z.string().trim().min(1, "Phone is required").max(40).optional(),
      dateOfBirth: z
        .string()
        .trim()
        .refine((v) => /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v)), "Invalid date of birth")
        .refine((v) => new Date(v) < new Date(), "Date of birth must be in the past")
        .optional(),
      county: z.union([objectId, z.literal("")]).optional(),
      authorizationID: z.string().trim().max(100).optional(),
    })
    .strict(),
});

export const UserManagementValidations = {
  createRiderZodSchema,
  updateRiderZodSchema,
  updateCoPayExemptZodSchema,
};
