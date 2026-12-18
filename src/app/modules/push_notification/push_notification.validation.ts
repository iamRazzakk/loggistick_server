import { z } from "zod";
import { USER_ROLES } from "../../../enums/user";
import { requiredError } from "../../../shared/zodRequired";

const pushNotificationBodySchema = z.object({
  title: z.string(requiredError("Title is required")).trim().min(1).max(150),
  message: z.string(requiredError("Message is required")).trim().min(1).max(1000),
  role: z.enum(Object.values(USER_ROLES) as [string, ...string[]], requiredError("Role is required")),
});

const createPushNotificationZodSchema = z.object({
  body: pushNotificationBodySchema,
});

export const PushNotificationValidations = { createPushNotificationZodSchema };
