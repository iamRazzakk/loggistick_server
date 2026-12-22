/** Template variables for a trip (same formats as the trip push texts). */
import { format, isValid, parseISO } from "date-fns";
import { User } from "../user";

export type BookingForNotice = {
  _id: unknown;
  userId?: unknown;
  driverId?: unknown;
  countyId?: unknown;
  serviceDate?: string;
  pickupTime?: string;
  pickupAddress?: string;
  dropOffAddress?: string;
  passengerCoPay?: number | null;
  bookingStatus?: string;
};

const idOf = (v: unknown) => (v == null ? "" : String((v as { _id?: unknown })?._id ?? v));

/** QA 2026-12-19: the canonical trip number everywhere: "LOGISS-30D91E". */
export const tripNo = (id: unknown) => {
  const short = idOf(id).slice(-6).toUpperCase();
  return short ? `LOGISS-${short}` : "";
};

export const usDate = (day?: string) => {
  if (!day) return "";
  const d = parseISO(day);
  return isValid(d) ? format(d, "MM/dd/yyyy") : day;
};

export const money = (n?: number | null) =>
  n != null && Number.isFinite(n) && n > 0 ? `$${n.toFixed(2)}` : "";

type Named = { firstName?: string; lastName?: string };
const nameOf = (u?: Named | null) =>
  [u?.firstName, u?.lastName].map((s) => s?.trim()).filter(Boolean).join(" ");

/** Populated rider/driver objects are used as they are; ids are looked up. */
const personName = async (v: unknown) => {
  if (!v) return "";
  if (typeof v === "object" && (v as Named).firstName !== undefined) return nameOf(v as Named);
  const id = idOf(v);
  if (!/^[a-f\d]{24}$/i.test(id)) return "";
  const u = await User.findById(id).select("firstName lastName").lean<Named>();
  return nameOf(u);
};

export const bookingVars = async (b: BookingForNotice) => ({
  tripNo: tripNo(b._id),
  date: usDate(b.serviceDate),
  time: b.pickupTime ?? "",
  pickup: b.pickupAddress ?? "",
  dropoff: b.dropOffAddress ?? "",
  amount: money(b.passengerCoPay),
  riderName: await personName(b.userId),
  driverName: (await personName(b.driverId)) || "Your driver",
});
