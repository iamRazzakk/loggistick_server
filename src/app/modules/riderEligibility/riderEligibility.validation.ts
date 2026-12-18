import { z } from "zod";
import { ELIGIBILITY_STATUSES } from "./riderEligibility.model";

const ymd = z
  .string()
  .trim()
  .refine((v) => v === "" || /^\d{4}-\d{2}-\d{2}$/.test(v), "Use a valid date")
  .optional();

const fields = {
  authorizationId: z.string().trim().min(1, "Authorization ID is required").max(100),
  firstName: z.string().trim().max(100).optional(),
  lastName: z.string().trim().min(1, "Last name is required").max(100),
  dateOfBirth: ymd,
  phone: z.string().trim().max(40).optional(),
  email: z
    .string()
    .trim()
    .max(200)
    .refine((v) => v === "" || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), "Email is not valid")
    .optional(),
  address: z.string().trim().max(300).optional(),
  validFrom: ymd,
  validTo: ymd,
  notes: z.string().trim().max(1000).optional(),
};

const create = z.object({
  body: z
    .object({
      countyId: z.string().regex(/^[a-f0-9]{24}$/i, "Funding Source is required"),
      ...fields,
      status: z.enum(ELIGIBILITY_STATUSES).optional(),
    })
    .strict(),
});

const update = z.object({
  body: z
    .object({
      authorizationId: fields.authorizationId.optional(),
      firstName: fields.firstName,
      lastName: fields.lastName.optional(),
      dateOfBirth: fields.dateOfBirth,
      phone: fields.phone,
      email: fields.email,
      address: fields.address,
      validFrom: fields.validFrom,
      validTo: fields.validTo,
      notes: fields.notes,
    })
    .strict(),
});

const status = z.object({
  body: z
    .object({
      action: z.enum(["suspend", "revoke", "reactivate", "expire", "unlink"]),
      reason: z.string().trim().max(500).optional(),
    })
    .strict(),
});

const link = z.object({
  params: z.object({ id: z.string().regex(/^[a-f0-9]{24}$/i, "Record is not valid") }),
  body: z
    .object({
      userId: z.string().regex(/^[a-f0-9]{24}$/i, "Choose a rider"),
      reason: z.string().trim().min(3, "Give a reason for linking").max(500),
    })
    .strict(),
});

export const RiderEligibilityValidation = { create, update, status, link };
