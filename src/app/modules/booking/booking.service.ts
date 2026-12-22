/**
 * Booking use cases, grouped by intent. Each lives in its own file so a use
 * case can change (or move to another service) without touching the others.
 */
import { createBookingIntoDB } from "./booking.create.service";
import { bulkAssignDriversInDB } from "./booking.dispatch.service";
import { calculateTotalTripPrice } from "./booking.pricing.service";
import {
  getAllApprovedBookingsFromDB,
  getAllBookingsFromDB,
  getAllMyBookingsFromDB,
  getBookingByIdFromDB,
  getScheduledBookingsFromDB,
  getSingleRiderBookingHistoryFromDB,
} from "./booking.read.service";
import {
  getTripHistoryExportFields,
  getTripHistoryFromDB,
  getTripHistoryInExcelFromDB,
} from "./booking.tripHistory.service";
import { getCancelPreviewFromDB, updateBookingInDB } from "./booking.update.service";
import { requestWillCallReturn } from "./booking.willCall";


export const BookingServices = {
  getCancelPreviewFromDB,
  createBookingIntoDB,
  getAllMyBookingsFromDB,
  getAllBookingsFromDB,
  getAllApprovedBookingsFromDB,
  getTripHistoryFromDB,
  updateBookingInDB,
  getBookingByIdFromDB,
  getScheduledBookingsFromDB,
  getSingleRiderBookingHistoryFromDB,
  calculateTotalTripPrice,
  getTripHistoryInExcelFromDB,
  getTripHistoryExportFields,
  bulkAssignDriversInDB,
  requestWillCallReturn,
};
