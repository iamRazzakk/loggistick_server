/** Create a booking (single or recurring) with a server-side fare. */
import { Booking } from "./booking.model";
import { IBooking } from "./booking.interface";
import { JwtPayload } from "jsonwebtoken";
import ApiError from "../../../errors/ApiErrors";
import { StatusCodes } from "http-status-codes";
import { generateRecurringDates } from "../../../util/recurringBooking";
import { Types } from "mongoose";
import { randomUUID } from "crypto";
import {
  bookingQueue,
  bookingQueueEvents,
  CREATE_RECURRING_BOOKINGS_JOB,
} from "../../../queue/booking.queue";
import { User } from "../user";
import { USER_ROLES } from "../../../enums/user";
import {
  pendingBookingNotificationCopy,
  presentBookingForViewer,
  presentBookingsForViewer,
  toBookingErrorMessage,
} from "./booking.presenter";
import { applyServerFare } from "./pricing/fareAdjustments";
import { getTripPrice } from "./pricing/tripQuote";
import {
  assertContractRulesBeforePrice,
  assertMaxMilesAfterQuote,
  companionChargeFor,
} from "./booking.contractRules";
import { toMoney } from "./pricing/tripPricing";
import {
  notifyAdmins,
  sendNotifications,
} from "../../../helpers/notificationsHelper";
import { LOCKED_FARE_FIELDS } from "./booking.constant";
import { pickupAppointmentError } from "../appApi";
import { BOOKING_JOB_WAIT_MS } from "./booking.constant";

/** Set by the server only (status flow / audit), never taken from the body. */
const SERVER_OWNED_FIELDS = [
  "noShowAt",
  "noShowBy",
  "noShowReason",
  "cancelledBy",
  "driverArrivedAt",
  "driverPicupAt",
  "driverDropOffAt",
  "adminStatus",
  "isApproved",
] as const;

/** What a rider may not choose for their own booking (staff may). */
const STAFF_ONLY_CREATE_FIELDS = [
  "userId",
  "driverId",
  "countyId",
  "payerSource",
  "adminOverride",
  "adminOverrideReason",
  "internalPrivateNote",
] as const;

export const createBookingIntoDB = async (user: JwtPayload, payload: IBooking) => {
  // remove locked fare fields from payload
  for (const key of LOCKED_FARE_FIELDS) {
    delete payload[key];
  }
  const writable = payload as unknown as Record<string, unknown>;
  for (const key of SERVER_OWNED_FIELDS) delete writable[key];

  const timeError = pickupAppointmentError(
    payload.pickupTime,
    payload.appointmentTime,
  );
  if (timeError) throw new ApiError(StatusCodes.BAD_REQUEST, timeError);
  const actor = await User.findById(user.id).select("role").lean();

  // A rider books for themself, under their own funding source (resolved from
  // their profile / pickup point), and can't use the admin override. Before,
  // `userId`, `countyId`, `payerSource` and `adminOverride` were all taken
  // from the body: book in another rider's name, bill a 100%-free funding
  // source, or skip program rules.
  if ((actor?.role ?? user.role) === USER_ROLES.USER) {
    for (const key of STAFF_ONLY_CREATE_FIELDS) delete writable[key];
  }

  // Manual entry: a dispatcher books the same way as an admin.
  if (
    actor?.role === USER_ROLES.SUPER_ADMIN ||
    actor?.role === USER_ROLES.DISPATCHER
  ) {
    payload.isApproved = "approved";
    payload.bookingStatus = payload.driverId ? "assigned" : "confirmed";
    if (payload.driverId) {
      await sendNotifications({
        receiver: payload.driverId,
        sender: user.id,
        text: "New booking created",
        referenceId: Math.random().toString(36).substring(2, 15),
        screen: "booking",
        type: "user",
      });
    }
  } else {
    payload.isApproved = "pending";
    payload.bookingStatus = "pending";
    delete payload.driverId;
  }

  payload.userId = new Types.ObjectId(payload.userId ?? user.id);
  const riderId =
    actor?.role === USER_ROLES.USER ? user.id : String(payload.userId);
  const bookingExtras = payload as IBooking & {
    countyId?: string;
    adminOverride?: boolean;
    adminOverrideReason?: string;
    actualGpsMileage?: number;
  };
  const rules = await assertContractRulesBeforePrice({
    pickup: payload.pickupLocation as [number, number],
    dropoff: payload.dropOffLocation as [number, number],
    stop: payload.stopAddress?.length
      ? (payload.stopAddress as [number, number])
      : undefined,
    countyId: bookingExtras.countyId?.toString(),
    userId: riderId,
    serviceDate: payload.serviceDate,
    pickupTime: payload.pickupTime,
    tripReason: payload.tripReason,
    passengerSeats: payload.passengerSeats,
    adminOverride: bookingExtras.adminOverride,
    adminOverrideReason: bookingExtras.adminOverrideReason,
  });
  const quote = await getTripPrice({
    pickup: payload.pickupLocation as [number, number],
    dropoff: payload.dropOffLocation as [number, number],
    stop: payload.stopAddress?.length
      ? (payload.stopAddress as [number, number])
      : undefined,
    countyId: bookingExtras.countyId?.toString() ?? String(rules.county._id),
    userId: riderId,
    tripType: payload.tripType,
    mobilityRequirements: payload.mobilityRequirements?.toString(),
    serviceDate: payload.serviceDate,
    actualGpsMileage: bookingExtras.actualGpsMileage,
  });
  assertMaxMilesAfterQuote({
    county: rules.county,
    zone: quote.zone,
    tripReason: payload.tripReason,
    billingMileage: quote.billingMileage,
    adminOverride: bookingExtras.adminOverride,
    adminOverrideReason: bookingExtras.adminOverrideReason,
    priorViolations: rules.violations,
  });
  const companionFee = companionChargeFor(rules.county, payload.passengerSeats);
  if (companionFee > 0) {
    quote.fundingSourceCharge = toMoney(
      quote.fundingSourceCharge + companionFee,
    );
    quote.organizationContribution = quote.fundingSourceCharge;
    quote.totalPrice = toMoney(
      quote.organizationContribution + quote.passengerCoPay,
    );
  }
  payload.countyId = rules.county._id;
  // Store the payer on the booking itself so reads never need County.payersId.
  if (!payload.payerSource && rules.county.payersId) {
    payload.payerSource = new Types.ObjectId(String(rules.county.payersId));
  }
  applyServerFare(payload, quote);

  const notifyAdminOfPendingBooking = async (referenceId: string) => {
    // Admin / dispatcher bookings are approved on create — nothing pending.
    if (payload.isApproved === "approved") return;
    const rider = await User.findById(payload.userId)
      .select("firstName middleName lastName")
      .lean();
    const copy = pendingBookingNotificationCopy(rider, payload);
    await notifyAdmins({
      sender: user.id,
      text: copy.text,
      description: copy.description,
      referenceId,
    });
  };

  if (!payload.recurringBooking) {
    const created = await Booking.create(payload);
    await notifyAdminOfPendingBooking(created._id.toString());
    return presentBookingForViewer(created.toObject(), actor?.role);
  }
  if (!payload.endDate) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "End date is required for recurring booking.",
    );
  }

  if (!payload.selectedDate || payload.selectedDate.length === 0) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Please select at least one recurring day.",
    );
  }
  const selectedDays = Array.isArray(payload.selectedDate)
    ? payload.selectedDate
    : [payload.selectedDate];
  const recurringDates = generateRecurringDates(
    payload.serviceDate,
    payload.endDate,
    selectedDays,
  );
  if (!recurringDates.length) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "No booking dates found for the selected days and date range.",
    );
  }
  const recurringBatchId = randomUUID();
  try {
    await bookingQueueEvents.waitUntilReady();
    const job = await bookingQueue.add(CREATE_RECURRING_BOOKINGS_JOB, {
      dates: recurringDates,
      payload: {
        ...payload,
        userId: payload.userId.toString(),
        mobilityRequirements: payload.mobilityRequirements.toString(),
        payerSource: payload.payerSource?.toString() || null,
        driverId: payload.driverId?.toString() || null,
        selectedDate: selectedDays,
        bookingStatus: "pending",
        recurringBatchId,
      },
    });

    const created = await job.waitUntilFinished(
      bookingQueueEvents,
      BOOKING_JOB_WAIT_MS,
    );
    await notifyAdminOfPendingBooking(recurringBatchId);
    return presentBookingsForViewer(created, actor?.role);
  } catch (error) {
    await Booking.deleteMany({ recurringBatchId });
    throw new ApiError(StatusCodes.BAD_REQUEST, toBookingErrorMessage(error));
  }
};
