import { z } from "zod";
import { USER_ROLES } from "../../../enums/user";

const pushNotificationBodySchema = z.object({
  title: z.string({ required_error: "Title is required" }).trim().min(1).max(150),
  message: z.string({ required_error: "Message is required" }).trim().min(1).max(1000),
  role: z.enum(Object.values(USER_ROLES) as [string, ...string[]], {
    required_error: "Role is required",
  }),
});

const createPushNotificationZodSchema = z.object({
  body: pushNotificationBodySchema,
});

export const PushNotificationValidations = { createPushNotificationZodSchema };
