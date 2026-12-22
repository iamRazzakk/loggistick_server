import { z } from "zod";
import { requiredError } from "../../../shared/zodRequired";

const vehicleBodySchema = z.object({
  manufacturer: z.string(requiredError("Manufacturer is required")),
  model: z.string(requiredError("Model is required")),
  year: z.number(requiredError("Year is required")),
  licensePlateNumber: z.string(requiredError("License plate number is required")),
  vinNumber: z.string(requiredError("Vin number is required")),
  // Free text typed by admin (e.g. "Wheelchair Van", "Stretcher Van XL").
  configurationType: z
    .string(requiredError("Configuration type is required"))
    .trim()
    .min(1, "Configuration type is required")
    .max(100, "Configuration type must be at most 100 characters"),
  maxPassengers: z.number(requiredError("Max passengers is required")),
  odometer: z.number(requiredError("Odometer is required")),
  nextServiceDate: z.coerce.date(requiredError("Next service date is required")),
  carrierProvider: z.string(requiredError("Carrier provider is required")),
  policyNumber: z.string(requiredError("Policy number is required")),
  insuranceExpirationDate: z.coerce.date(requiredError("Insurance expiration date is required")),
  isActive: z.boolean(requiredError("isActive is required")).default(true),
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
