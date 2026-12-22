import { z } from "zod";
import { requiredError } from "../../../shared/zodRequired";

const faqBodySchema = z.object({
  question: z.string(requiredError("Question is required")),
  ans: z.string(requiredError("Answer is required")),
  role: z.enum(["DISPATCHER", "USER"], requiredError("Role is required")),
});

const createFaqZodSchema = z.object({
  body: faqBodySchema,
});

const updateFaqZodSchema = z.object({
  body: faqBodySchema.partial(),
});

export const FaqValidations = {
  createFaqZodSchema,
  updateFaqZodSchema,
};
