/**
 * Booking use cases, grouped by intent. Each lives in its own file so a use
 * case can change (or move to another service) without touching the others.
 */
import { createBookingIntoDB } from "./booking.create.service";
import { bulkAssignDriversInDB } from "./booking.dispatch.service";
import { previewBulkAssign } from "./booking.bulkAssign";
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
  getCountyReportCount,
  getCountyReportFields,
  getTripHistoryExportFields,
  getTripHistoryFromDB,
  getTripHistoryInExcelFromDB,
} from "./booking.tripHistory.service";
import {
  getAssignCheckFromDB,
  getCancelPreviewFromDB,
  updateBookingInDB,
} from "./booking.update.service";
import {
  cancelSeriesInDB,
  extendSeriesInDB,
  getBookingSeriesFromDB,
  updateSeriesTimesInDB,
} from "./booking.series.service";
import { requestWillCallReturn } from "./booking.willCall";
import { getDaySummary } from "./booking.daySummary";
import { logRiderCall } from "./booking.callLog";


export const BookingServices = {
  getCancelPreviewFromDB,
  getAssignCheckFromDB,
  getBookingSeriesFromDB,
  cancelSeriesInDB,
  updateSeriesTimesInDB,
  extendSeriesInDB,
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
  getCountyReportFields,
  getCountyReportCount,
  getDaySummary,
  logRiderCall,
  bulkAssignDriversInDB,
  previewBulkAssign,
  requestWillCallReturn,
};
