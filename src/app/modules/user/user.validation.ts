import { z } from "zod";
import { USER_ROLES } from "../../../enums/user";
import { DISPATCHER_FRONTEND_ROUTES } from "../../../util/permissionRouteList";
import { requiredError } from "../../../shared/zodRequired";

const createAdminZodSchema = z.object({
  body: z.object({
    name: z.string(requiredError("Name is required")),
    email: z
      .string(requiredError("Email is required"))
      .email({ message: "Invalid email address" }),
    password: z.string(requiredError("Password is required")),
    role: z.enum(Object.values(USER_ROLES) as [string, ...string[]], requiredError("Role is required")),
  }),
});

const createUserZodSchema = z.object({
  body: z.object({
    name: z.string(requiredError("Name is required")),
    email: z
      .string(requiredError("Email is required"))
      .email({ message: "Invalid email address" }),
    password: z.string(requiredError("Password is required")),
    role: z.enum(Object.values(USER_ROLES) as [string, ...string[]], requiredError("Role is required")),
    contact: z.string(requiredError("Contact is required")),
    location: z.string().optional(),
  }),
});

const updateDispatcherRoutesZodSchema = z.object({
  body: z
    .object({
      accessScope: z.array(z.enum(DISPATCHER_FRONTEND_ROUTES), requiredError("Access scope is required")),
    })
    .strict(),
});

const objectId = z.string().trim().regex(/^[a-f\d]{24}$/i, "Invalid id");

/** QA-17 data scope: all data, or organizations / Funding Sources / private pay. */
export const dataScopeZodSchema = z
  .object({
    all: z.boolean(),
    payerIds: z.array(objectId).max(200).optional(),
    countyIds: z.array(objectId).max(500).optional(),
    includePrivatePay: z.boolean().optional(),
  })
  .strict();

const updateDispatcherAccessZodSchema = z.object({
  body: z
    .object({
      roleId: z.string().trim().min(1).nullable().optional(),
      accessScope: z.array(z.enum(DISPATCHER_FRONTEND_ROUTES)).optional(),
      dataScope: dataScopeZodSchema.optional(),
    })
    .strict()
    .refine((b) => Boolean(b.roleId) || Array.isArray(b.accessScope), {
      message: "Choose a role or the pages this user may open.",
    }),
});

const fcmTokenZodSchema = z.object({
  body: z.object({
    fcmToken: z
      .string(requiredError("fcmToken is required"))
      .trim()
      .min(1, "fcmToken is required")
      .max(4096),
  }),
});

export const UserValidation = {
  fcmTokenZodSchema,
  createAdminZodSchema,
  createUserZodSchema,
  updateDispatcherRoutesZodSchema,
  updateDispatcherAccessZodSchema,
};
