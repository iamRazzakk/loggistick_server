import { z } from "zod";
import { requiredError } from "../../../../shared/zodRequired";

const mobilityZodSchema = z.object({
  name: z.string(requiredError("Name is required")),
  price: z.coerce.number(requiredError("Price is required")),
  //   icon: z
  //     .string({
  //       required_error: "Icon is required",
  //     })
  //     .optional(),
  status: z.boolean().optional(),
});

const createMobilityZodSchema = z.object({
  body: mobilityZodSchema,
});

const updateMobilityZodSchema = z.object({
  body: mobilityZodSchema.partial(),
});

export const MobilityValidations = {
  createMobilityZodSchema,
  updateMobilityZodSchema,
};
