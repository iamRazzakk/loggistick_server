import { z } from "zod";
import { requiredError } from "../../../shared/zodRequired";

const permissions = z.array(z.string().trim().min(1).max(80)).max(300);

const createRoleZodSchema = z.object({
  body: z
    .object({
      name: z.string(requiredError("Name is required")).trim().min(2).max(60),
      description: z.string().trim().max(300).optional(),
      permissions,
      isActive: z.boolean().optional(),
    })
    .strict(),
});

const updateRoleZodSchema = z.object({
  body: z
    .object({
      name: z.string().trim().min(2).max(60).optional(),
      description: z.string().trim().max(300).optional(),
      permissions: permissions.optional(),
      isActive: z.boolean().optional(),
    })
    .strict(),
});

export const RoleValidations = { createRoleZodSchema, updateRoleZodSchema };
