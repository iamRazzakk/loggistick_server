import QueryBuilder from "../../builder/queryBuilder";
import { Payment } from "./payment.model";
import { PaymentExportRow, paymentTable } from "./payment.export";
import {
  exportTypeFromQuery,
  writeTabularExport,
} from "../../../shared/tabularExport";
import { runExportJob } from "../../../helpers/runExportJob";
import { EXPORT_PAYMENTS_JOB } from "../../../queue/export.queue";
import { JwtPayload } from "jsonwebtoken";
import { Booking } from "../booking";
import {
  DATA_SCOPE_QUERY_KEYS,
  DataScope,
  fundingSourceFilter,
  getDataScope,
  scopeFromQuery,
  scopeToQuery,
} from "../../../helpers/dataScope";

/**
 * QA-17: a payment belongs to a Funding Source through its booking. Staff
 * limited to some Funding Sources see payments of those bookings only.
 */
const paymentScopeFilter = async (scope: DataScope | null): Promise<Record<string, unknown>> =>
  scope ? { bookingId: { $in: await Booking.distinct("_id", fundingSourceFilter(scope)) } } : {};

const PAYMENT_LIST_MAX_LIMIT = 100;

const toPositiveInt = (value: unknown, fallback: number) => {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};

const getAllPaymentsFromDB = async (query: Record<string, any>, user?: JwtPayload) => {
  // Admin-only list, but still one request must not pull the whole collection.
  const safeQuery = {
    ...query,
    page: Math.min(toPositiveInt(query.page, 1), 10_000),
    limit: Math.min(toPositiveInt(query.limit, 10), PAYMENT_LIST_MAX_LIMIT),
  };
  const qb = new QueryBuilder(Payment.find(), safeQuery)
    .filter()
    .search(["txnNumber", "paymentStatus"])
    .sort()
    .paginate()
    .populate(["userId"], {
      userId: "email firstName middleName lastName profile contact",
    });
  const inScope = await paymentScopeFilter(await getDataScope(user));
  if (Object.keys(inScope).length) qb.modelQuery = qb.modelQuery.and([inScope]);
  const [data, meta] = await Promise.all([
    qb.modelQuery.lean(),
    qb.getPaginationInfo(),
  ]);
  return { data, meta };
};

// over view payment

const getPaymentOverViewFromDB = async (user?: JwtPayload) => {
  // Summed in MongoDB: O(1) memory (was: every payment loaded into Node).
  const [row] = await Payment.aggregate<{ total: number }>([
    // Collected money only: failed attempts are listed too (QA 23 Dec 2026).
    { $match: { ...(await paymentScopeFilter(await getDataScope(user))), paymentStatus: "paid" } },
    { $group: { _id: null, total: { $sum: { $ifNull: ["$price", 0] } } } },
  ]);
  return row?.total ?? 0;
};

export const buildPaymentFile = async (query: Record<string, any>) => {
  const payments = await Payment.find(await paymentScopeFilter(scopeFromQuery(query)))
    .populate("userId", "email firstName lastName")
    .lean();

  return writeTabularExport({
    format: exportTypeFromQuery(query),
    ...paymentTable(payments as PaymentExportRow[]),
  });
};

const exportAllPaymentsDataInExcelFormatFromDB = async (
  query: Record<string, any>,
  user?: JwtPayload,
) => {
  // The worker only gets the query: carry the scope in it, never the client's own keys.
  const scopedQuery: Record<string, any> = { ...query };
  for (const key of DATA_SCOPE_QUERY_KEYS) delete scopedQuery[key];
  Object.assign(scopedQuery, scopeToQuery(await getDataScope(user)));
  return runExportJob(EXPORT_PAYMENTS_JOB, { query: scopedQuery });
};

export const PaymentServices = {
  getAllPaymentsFromDB,
  getPaymentOverViewFromDB,
  exportAllPaymentsDataInExcelFormatFromDB,
};
