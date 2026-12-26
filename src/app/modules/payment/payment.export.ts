import { ExportCell, ExportColumn } from "../../../shared/tabularExport";
import { displayName } from "../../../util/formatText";
import { formatTripNumber } from "../../../util/tripNumber";
import { formatInstant } from "../../../util/tripStamp";

type PaymentUser = {
  email?: string;
  firstName?: string;
  lastName?: string;
} | null;

export type PaymentExportRow = {
  txnNumber?: string;
  price?: number;
  paymentStatus?: string;
  failureReason?: string;
  userId?: PaymentUser;
  bookingId?: unknown;
  createdAt?: Date | string;
  updatedAt?: Date | string;
};

type PaymentColumn = ExportColumn & {
  pick: (payment: PaymentExportRow) => ExportCell;
};

const text = (value?: string | number | null) => value ?? "";

const COLUMNS: PaymentColumn[] = [
  {
    header: "Txn Number",
    key: "txnNumber",
    width: 24,
    pick: (payment) => text(payment.txnNumber),
  },
  {
    header: "Price",
    key: "price",
    width: 12,
    pick: (payment) => text(payment.price),
  },
  {
    header: "Payment Status",
    key: "paymentStatus",
    width: 18,
    pick: (payment) => text(payment.paymentStatus),
  },
  {
    header: "Failure Reason",
    key: "failureReason",
    width: 32,
    pick: (payment) => text(payment.failureReason),
  },
  {
    header: "Email",
    key: "userEmail",
    width: 28,
    pick: (payment) => payment.userId?.email ?? "",
  },
  {
    header: "Name",
    key: "userName",
    width: 24,
    pick: (payment) => displayName(payment.userId),
  },
  {
    header: "Trip Number",
    key: "tripNumber",
    width: 18,
    pick: (payment) => formatTripNumber(payment.bookingId),
  },
  {
    header: "Booking Id",
    key: "bookingId",
    width: 28,
    pick: (payment) => String(payment.bookingId ?? ""),
  },
  {
    header: "Created At",
    key: "createdAt",
    width: 22,
    pick: (payment) =>
      // Same clock as the Transactions page, with its zone (QA 25 Dec 2026).
      formatInstant(payment.createdAt, undefined, true),
  },
];

export const paymentTable = (payments: PaymentExportRow[]) => ({
  sheetName: "Payments",
  filename: "payments",
  columns: COLUMNS.map(({ header, key, width }) => ({ header, key, width })),
  rows: payments.map((payment) =>
    Object.fromEntries(
      COLUMNS.map((column) => [column.key, column.pick(payment)]),
    ),
  ),
});
