/**
 * QA-15: where each working driver is now, for the dispatch map. Never
 * pretends: every position carries its time, and anything older than
 * LIVE_MAX_AGE_MS is "last known", not live.
 */
import { USER_ROLES } from "../../../enums/user";
import { Booking } from "../booking";
import { isDriverOnDuty } from "../driverduty";
import { User } from "../user";
import { readLastKeptPoint } from "./drivertracking.cache";

/** A position newer than this is shown as live. */
export const LIVE_MAX_AGE_MS = 2 * 60 * 1000;

/** Trip statuses with a driver on the road. */
const ACTIVE_STATUSES = ["assigned", "in-progress", "confirmed", "trip-started"] as const;

type Fix = { lat: number; lng: number; at: number };

/** The newer of two fixes (either may be missing). */
export const newestFix = (a: Fix | null, b: Fix | null): Fix | null => {
  if (!a) return b;
  if (!b) return a;
  return b.at > a.at ? b : a;
};

export const presentFix = (fix: Fix | null, now = Date.now()) =>
  fix
    ? {
        lat: fix.lat,
        lng: fix.lng,
        at: new Date(fix.at).toISOString(),
        ageSeconds: Math.max(0, Math.round((now - fix.at) / 1000)),
        live: now - fix.at <= LIVE_MAX_AGE_MS,
      }
    : null;

const validFix = (lat: unknown, lng: unknown, at: unknown): Fix | null => {
  const la = Number(lat);
  const ln = Number(lng);
  const t = at instanceof Date ? at.getTime() : typeof at === "number" ? at : Date.parse(String(at ?? ""));
  if (!Number.isFinite(la) || !Number.isFinite(ln) || !Number.isFinite(t)) return null;
  if (Math.abs(la) > 90 || Math.abs(ln) > 180) return null;
  return { lat: la, lng: ln, at: t };
};

/** On-duty drivers and drivers on an active trip, with their latest position. */
export const getLiveDrivers = async (now = Date.now()) => {
  const [drivers, trips] = await Promise.all([
    User.find({
      role: USER_ROLES.DRIVER,
      applicationStatus: "approved",
      isBanned: { $ne: true },
    })
      .select("firstName lastName")
      .limit(1000)
      .lean<{ _id: unknown; firstName?: string; lastName?: string }[]>(),
    Booking.find({ bookingStatus: { $in: ACTIVE_STATUSES }, driverId: { $ne: null } })
      .select("driverId bookingStatus driverLastLocation pickupAddress dropOffAddress pickupLocation dropOffLocation")
      .lean<any[]>(),
  ]);

  const tripsByDriver = new Map<string, any[]>();
  for (const trip of trips) {
    const key = String(trip.driverId);
    tripsByDriver.set(key, [...(tripsByDriver.get(key) ?? []), trip]);
  }

  const rows = await Promise.all(
    drivers.map(async (driver) => {
      const id = String(driver._id);
      const driverTrips = tripsByDriver.get(id) ?? [];
      const onDuty = await isDriverOnDuty(id).catch(() => false);
      if (!onDuty && !driverTrips.length) return null;
      const kept = await readLastKeptPoint(id).catch(() => null);
      let fix = kept ? validFix(kept.lat, kept.lng, kept.t) : null;
      for (const trip of driverTrips) {
        const g = trip.driverLastLocation;
        fix = newestFix(fix, g ? validFix(g.lat, g.lng, g.at) : null);
      }
      // The trip on the road now (picked up first, then on the way, …).
      const order = ["trip-started", "confirmed", "in-progress", "assigned"];
      const current = [...driverTrips].sort(
        (a, b) => order.indexOf(a.bookingStatus) - order.indexOf(b.bookingStatus),
      )[0];
      return {
        driverId: id,
        name: [driver.firstName, driver.lastName].filter(Boolean).join(" ").trim() || "Driver",
        onDuty,
        location: presentFix(fix, now),
        trip: current
          ? {
              bookingId: String(current._id),
              status: current.bookingStatus,
              pickupAddress: current.pickupAddress ?? null,
              dropOffAddress: current.dropOffAddress ?? null,
              pickupLocation: current.pickupLocation?.coordinates ?? current.pickupLocation ?? null,
              dropOffLocation: current.dropOffLocation?.coordinates ?? current.dropOffLocation ?? null,
            }
          : null,
      };
    }),
  );
  return {
    generatedAt: new Date(now).toISOString(),
    liveMaxAgeSeconds: LIVE_MAX_AGE_MS / 1000,
    drivers: rows.filter(Boolean),
  };
};
