import { z } from "zod";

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
      .string({ required_error: "First name is required" })
      .trim()
      .min(1, "First name is required")
      .max(60),
    middleName: z.string().trim().max(60).optional(),
    lastName: z
      .string({ required_error: "Last name is required" })
      .trim()
      .min(1, "Last name is required")
      .max(60),
    email: z
      .string({ required_error: "Email is required" })
      .trim()
      .email("Invalid email address"),
    contact: z
      .string({ required_error: "Contact is required" })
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
    isCoPayExempt: z.boolean({ required_error: "isCoPayExempt is required" }),
  }),
});

export const UserManagementValidations = {
  createRiderZodSchema,
  updateCoPayExemptZodSchema,
};
