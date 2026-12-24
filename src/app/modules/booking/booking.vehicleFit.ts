/**
 * Whether a vehicle can carry a rider's mobility need (QA 23 Dec 2026).
 * Vehicle types are free text typed in Fleet ("Wheelchair Van",
 * "stretcher_van"), so this looks for the words. Same rule as the dashboard's
 * `isVehicleMatch`.
 */
const NEEDS: readonly { need: RegExp; vehicle: RegExp }[] = [
  { need: /stretcher|gurney/i, vehicle: /stretcher|gurney/i },
  { need: /wheel\s?chair/i, vehicle: /wheel\s?chair|\bwav\b/i },
];

const words = (value: unknown) =>
  typeof value === "string" ? value.replace(/[_-]+/g, " ").trim() : "";

/** Wheelchair and stretcher riders need a matching vehicle; others fit any. */
export const needsSpecialVehicle = (mobility: unknown): boolean =>
  NEEDS.some((n) => n.need.test(words(mobility)));

export type VehicleSpec = {
  configurationType?: string;
  wheelchairCapacity?: number;
  rampOrLift?: string;
  hasSecurement?: boolean;
  /** [longitude, latitude] of where the vehicle starts its day. */
  depotLocation?: number[];
};

/**
 * What Fleet records about the vehicle decides; only when it says nothing
 * (older vehicles) does the type text.
 */
export const vehicleFits = (vehicle: VehicleSpec | null | undefined, mobility: unknown): boolean => {
  const rule = NEEDS.find((n) => n.need.test(words(mobility)));
  if (!rule) return true;
  if (rule === NEEDS[1]) {
    if (
      vehicle?.wheelchairCapacity === 0 ||
      vehicle?.rampOrLift === "none" ||
      vehicle?.hasSecurement === false
    ) {
      return false;
    }
    if (vehicle?.wheelchairCapacity) return true;
  }
  return rule.vehicle.test(words(vehicle?.configurationType));
};
