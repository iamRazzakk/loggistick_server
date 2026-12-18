import { z } from "zod";
import {
  BROADCAST_AUDIENCES,
  BROADCAST_CHANNELS,
  BROADCAST_MAX_USER_IDS,
} from "./broadcast.interface";
import { requiredError } from "../../../shared/zodRequired";

const audienceSchema = z.enum(BROADCAST_AUDIENCES);
const objectIdSchema = z.string().regex(/^[0-9a-f]{24}$/i, "Invalid id");
const countyIdsSchema = z.array(objectIdSchema).max(100, "Choose at most 100 Funding Sources").optional();
const channelsSchema = z
  .array(z.enum(BROADCAST_CHANNELS))
  .min(1, "Choose at least one channel")
  .optional();

const sendBroadcastZodSchema = z.object({
  body: z
    .object({
      title: z
        .string(requiredError("Title is required"))
        .trim()
        .min(1, "Title is required")
        .max(150),
      description: z
        .string(requiredError("Description is required"))
        .trim()
        .min(1, "Description is required")
        .max(1000),
      audience: z.union([
        audienceSchema,
        z.array(audienceSchema).min(1, "Audience is required"),
      ], requiredError("Audience is required")),
      // QA-14 N-111/112: optional targeting and channels.
      countyIds: countyIdsSchema,
      userIds: z
        .array(objectIdSchema)
        .min(1, "Choose at least one person")
        .max(BROADCAST_MAX_USER_IDS, `Choose at most ${BROADCAST_MAX_USER_IDS} people`)
        .optional(),
      channels: channelsSchema,
    }),
});

/** Preview takes the same body as send. */
const previewBroadcastZodSchema = sendBroadcastZodSchema;

/** Card counts: the targeting that changes the numbers, nothing else. */
const audienceCountsZodSchema = z.object({
  body: z.object({ countyIds: countyIdsSchema, channels: channelsSchema }),
});

export const BroadcastValidation = {
  sendBroadcastZodSchema,
  previewBroadcastZodSchema,
  audienceCountsZodSchema,
};
