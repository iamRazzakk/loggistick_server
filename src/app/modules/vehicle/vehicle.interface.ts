import { Model } from "mongoose";

export type IVehicle = {
  manufacturer: string;
  model: string;
  year: number;
  licensePlateNumber: string;
  vinNumber: string;
  /** Free text typed by admin (older records hold e.g. "wheelchair_van"). */
  configurationType: string;
  maxPassengers: number;
  /** Wheelchair places; not set on vehicles saved before 24 Dec 2026. */
  wheelchairCapacity?: number;
  rampOrLift?: "none" | "ramp" | "lift";
  /** Wheelchair securement (tie-downs) fitted. */
  hasSecurement?: boolean;
  /** Where the vehicle starts and ends its day (run sheet pull-out / pull-in). */
  depotAddress?: string;
  /** [longitude, latitude] of `depotAddress`. */
  depotLocation?: number[];
  odometer: number;
  nextServiceDate: Date;
  carrierProvider: string;
  policyNumber: string;
  insuranceExpirationDate: Date;
  isActive: boolean;
};

export type VehicleModel = Model<IVehicle>;
