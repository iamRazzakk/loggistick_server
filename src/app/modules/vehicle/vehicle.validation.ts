import { z } from "zod";

const vehicleBodySchema = z.object({
  manufacturer: z.string({ required_error: "Manufacturer is required" }),
  model: z.string({ required_error: "Model is required" }),
  year: z.number({ required_error: "Year is required" }),
  licensePlateNumber: z.string({
    required_error: "License plate number is required",
  }),
  vinNumber: z.string({ required_error: "Vin number is required" }),
  // Free text typed by admin (e.g. "Wheelchair Van", "Stretcher Van XL").
  configurationType: z
    .string({ required_error: "Configuration type is required" })
    .trim()
    .min(1, "Configuration type is required")
    .max(100, "Configuration type must be at most 100 characters"),
  maxPassengers: z.number({ required_error: "Max passengers is required" }),
  odometer: z.number({ required_error: "Odometer is required" }),
  nextServiceDate: z.coerce.date({
    required_error: "Next service date is required",
  }),
  carrierProvider: z.string({
    required_error: "Carrier provider is required",
  }),
  policyNumber: z.string({ required_error: "Policy number is required" }),
  insuranceExpirationDate: z.coerce.date({
    required_error: "Insurance expiration date is required",
  }),
  isActive: z.boolean({ required_error: "isActive is required" }).default(true),
});

const createVehicleZodSchema = z.object({
  body: vehicleBodySchema,
});

const updateVehicleZodSchema = z.object({
  body: vehicleBodySchema.partial(),
});

export const VehicleValidations = {
  createVehicleZodSchema,
  updateVehicleZodSchema,
};
