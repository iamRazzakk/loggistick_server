import QueryBuilder from "../../builder/queryBuilder";
import { Payment } from "./payment.model";
import { PaymentExportRow, paymentTable } from "./payment.export";
import {
  exportTypeFromQuery,
  writeTabularExport,
} from "../../../shared/tabularExport";
import { runExportJob } from "../../../helpers/runExportJob";
import { EXPORT_PAYMENTS_JOB } from "../../../queue/export.queue";

const PAYMENT_LIST_MAX_LIMIT = 100;

const toPositiveInt = (value: unknown, fallback: number) => {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};

const getAllPaymentsFromDB = async (query: Record<string, any>) => {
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
  const [data, meta] = await Promise.all([
    qb.modelQuery.lean(),
    qb.getPaginationInfo(),
  ]);
  return { data, meta };
};

// over view payment

const getPaymentOverViewFromDB = async () => {
  // Summed in MongoDB: O(1) memory (was: every payment loaded into Node).
  const [row] = await Payment.aggregate<{ total: number }>([
    { $group: { _id: null, total: { $sum: { $ifNull: ["$price", 0] } } } },
  ]);
  return row?.total ?? 0;
};

export const buildPaymentFile = async (query: Record<string, any>) => {
  const payments = await Payment.find()
    .populate("userId", "email firstName lastName")
    .lean();

  return writeTabularExport({
    format: exportTypeFromQuery(query),
    ...paymentTable(payments as PaymentExportRow[]),
  });
};

const exportAllPaymentsDataInExcelFormatFromDB = (query: Record<string, any>) =>
  runExportJob(EXPORT_PAYMENTS_JOB, { query });

export const PaymentServices = {
  getAllPaymentsFromDB,
  getPaymentOverViewFromDB,
  exportAllPaymentsDataInExcelFormatFromDB,
};
