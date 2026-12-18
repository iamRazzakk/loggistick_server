import { z } from "zod";
import { USER_ROLES } from "../../../enums/user";
import { DISPATCHER_FRONTEND_ROUTES } from "../../../util/permissionRouteList";

const createAdminZodSchema = z.object({
  body: z.object({
    name: z.string({ required_error: "Name is required" }),
    email: z
      .string({ required_error: "Email is required" })
      .email({ message: "Invalid email address" }),
    password: z.string({ required_error: "Password is required" }),
    role: z.enum(Object.values(USER_ROLES) as [string, ...string[]], {
      required_error: "Role is required",
    }),
  }),
});

const createUserZodSchema = z.object({
  body: z.object({
    name: z.string({ required_error: "Name is required" }),
    email: z
      .string({ required_error: "Email is required" })
      .email({ message: "Invalid email address" }),
    password: z.string({ required_error: "Password is required" }),
    role: z.enum(Object.values(USER_ROLES) as [string, ...string[]], {
      required_error: "Role is required",
    }),
    contact: z.string({ required_error: "Contact is required" }),
    location: z.string().optional(),
  }),
});

const updateDispatcherRoutesZodSchema = z.object({
  body: z
    .object({
      accessScope: z.array(z.enum(DISPATCHER_FRONTEND_ROUTES), {
        required_error: "Access scope is required",
      }),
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
      .string({ required_error: "fcmToken is required" })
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
