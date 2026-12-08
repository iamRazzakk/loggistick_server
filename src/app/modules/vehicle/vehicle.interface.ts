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
  odometer: number;
  nextServiceDate: Date;
  carrierProvider: string;
  policyNumber: string;
  insuranceExpirationDate: Date;
  isActive: boolean;
};

export type VehicleModel = Model<IVehicle>;
