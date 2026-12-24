// QA-17 data scope on finance, reports and trip activity: a Chesterfield
// dispatcher sees only payments, reports and trip steps of Chesterfield's
// trips. Unscoped users (Super Admin, "all data" staff) are unchanged.

import { Types } from "mongoose";

const CHESTERFIELD = new Types.ObjectId("64b7f0c2a1b2c3d4e5f6c001");
const IN_TRIP = "64b7f0c2a1b2c3d4e5f6b001";
const OUT_TRIP = "64b7f0c2a1b2c3d4e5f6b002";
const REPORT = "64b7f0c2a1b2c3d4e5f6d001";
const RIDER = "64b7f0c2a1b2c3d4e5f60001";
const DRIVER = "64b7f0c2a1b2c3d4e5f60002";
const scoped = { id: "64b7f0c2a1b2c3d4e5f6a001", role: "DISPATCHER" };
const admin = { id: "64b7f0c2a1b2c3d4e5f6a002", role: "SUPER_ADMIN" };
const SCOPE = { countyIds: [CHESTERFIELD], includePrivatePay: false };

type Call = { name: string; args: any[] };
let calls: Call[] = [];
const callsOf = (name: string) => calls.filter((c) => c.name === name);

const makeQuery = (result: any, label: string) => {
  const q: any = {};
  for (const name of ["find", "select", "sort", "skip", "limit", "populate", "lean", "and"]) {
    q[name] = (...args: any[]) => {
      calls.push({ name: `${label}.${name}`, args });
      return name === "lean" ? Promise.resolve(result) : q;
    };
  }
  q.exec = async () => result;
  q.then = (res: any, rej: any) => Promise.resolve(result).then(res, rej);
  q.getFilter = () => ({});
  q.model = { countDocuments: async () => 0 };
  return q;
};

jest.mock("../../src/config/redis.config", () => ({ __esModule: true, default: {}, RedisClient: {} }));
jest.mock("../../src/helpers/dataScope", () => ({
  ...jest.requireActual("../../src/helpers/dataScope"),
  getDataScope: async (actor: any) => (actor?.role === "DISPATCHER" ? SCOPE : null),
}));

const bookingDistinct = jest.fn(async (..._a: any[]) => [IN_TRIP]);
const bookingExists = jest.fn(async (f: any) =>
  JSON.stringify(f).includes(IN_TRIP) ? { _id: IN_TRIP } : null,
);
const BookingMock = {
  distinct: (...a: any[]) => bookingDistinct(...a),
  exists: (f: any) => bookingExists(f),
  find: () => makeQuery([], "Booking"),
  findById: (id: string) => ({
    select: () => ({ lean: async () => ({ _id: id, userId: RIDER, driverId: DRIVER }) }),
  }),
};
jest.mock("../../src/app/modules/booking/booking.model", () => ({ Booking: BookingMock }));
jest.mock("../../src/app/modules/booking", () => ({ Booking: BookingMock }));

const paymentAggregate = jest.fn(async (_p: any) => [{ total: 40 }]);
jest.mock("../../src/app/modules/payment/payment.model", () => ({
  Payment: {
    find: (...args: any[]) => {
      calls.push({ name: "Payment.find", args });
      return makeQuery([], "Payment");
    },
    aggregate: (p: any) => paymentAggregate(p),
  },
}));
const runExportJob = jest.fn(async (..._a: any[]) => ({ fileName: "x" }));
jest.mock("../../src/helpers/runExportJob", () => ({
  runExportJob: (...a: any[]) => runExportJob(...a),
}));
jest.mock("../../src/queue/export.queue", () => ({ EXPORT_PAYMENTS_JOB: "export-payments" }));
const writeTabularExport = jest.fn(async (..._a: any[]) => ({ fileName: "p.xlsx" }));
jest.mock("../../src/shared/tabularExport", () => ({
  exportTypeFromQuery: () => "xlsx",
  writeTabularExport: (...a: any[]) => writeTabularExport(...a),
}));

let reportTrip = IN_TRIP;
const reportsCreate = jest.fn(async (doc: any) => ({ _id: REPORT, ...doc }));
jest.mock("../../src/app/modules/reports/reports.model", () => ({
  Reports: {
    distinct: async () => [IN_TRIP, OUT_TRIP],
    find: (...args: any[]) => {
      calls.push({ name: "Reports.find", args });
      return makeQuery([], "Reports");
    },
    findById: (id: string) => {
      const doc = id === REPORT ? { _id: REPORT, tripId: reportTrip } : null;
      const p: any = Promise.resolve(doc);
      p.select = () => ({ lean: async () => doc });
      p.populate = async () => doc;
      p.lean = async () => doc;
      return p;
    },
    findByIdAndDelete: jest.fn(async () => ({ _id: REPORT })),
    create: (doc: any) => reportsCreate(doc),
  },
}));
jest.mock("../../src/app/modules/user", () => ({ User: { findById: () => makeQuery(null, "User") } }));
jest.mock("../../src/queue/email.queue", () => ({ reportAssignedQueue: { add: jest.fn() } }));

const activityDistinct = jest.fn(async (..._a: any[]) => [IN_TRIP, OUT_TRIP]);
const activityCount = jest.fn(async (_f: any) => 1);
jest.mock("../../src/app/modules/tripActivity/tripActivity.model", () => ({
  TripActivity: {
    distinct: (...a: any[]) => activityDistinct(...a),
    find: (...args: any[]) => {
      calls.push({ name: "TripActivity.find", args });
      return makeQuery([], "TripActivity");
    },
    countDocuments: (f: any) => activityCount(f),
  },
}));

import { PaymentServices, buildPaymentFile } from "../../src/app/modules/payment/payment.service";
import { ReportsServices } from "../../src/app/modules/reports/reports.service";
import { TripActivityServices } from "../../src/app/modules/tripActivity/tripActivity.service";

beforeEach(() => {
  calls = [];
  reportTrip = IN_TRIP;
  jest.clearAllMocks();
});

const scopeOfBookings = () => bookingDistinct.mock.calls.map((c) => JSON.stringify(c[1]));

describe("payments", () => {
  it("lists only payments of in-scope trips for a scoped user", async () => {
    await PaymentServices.getAllPaymentsFromDB({ bookingId: OUT_TRIP }, scoped);
    const and = callsOf("Payment.and");
    expect(and).toHaveLength(1);
    expect(and[0].args[0]).toEqual([{ bookingId: { $in: [IN_TRIP] } }]);
    expect(scopeOfBookings()[0]).toContain(String(CHESTERFIELD));
  });

  it("leaves the list alone for unscoped users", async () => {
    await PaymentServices.getAllPaymentsFromDB({}, admin);
    expect(callsOf("Payment.and")).toHaveLength(0);
    expect(bookingDistinct).not.toHaveBeenCalled();
  });

  it("sums revenue of in-scope trips only", async () => {
    await PaymentServices.getPaymentOverViewFromDB(scoped);
    expect(paymentAggregate.mock.calls[0][0][0]).toEqual({
      $match: { bookingId: { $in: [IN_TRIP] }, paymentStatus: "paid" },
    });
    await PaymentServices.getPaymentOverViewFromDB(admin);
    expect(paymentAggregate.mock.calls[1][0][0]).toEqual({ $match: { paymentStatus: "paid" } });
  });

  it("export job carries the user's scope, never the client's own keys", async () => {
    await PaymentServices.exportAllPaymentsDataInExcelFormatFromDB(
      { scopeCountyIds: "", scopePrivatePay: "1", exportType: "xlsx" },
      scoped,
    );
    const job = runExportJob.mock.calls[0][1] as any;
    expect(job.query.scopeCountyIds).toBe(String(CHESTERFIELD));
    expect(job.query.scopePrivatePay).toBe("0");

    await PaymentServices.exportAllPaymentsDataInExcelFormatFromDB(
      { scopeCountyIds: String(CHESTERFIELD) },
      admin,
    );
    const open = runExportJob.mock.calls[1][1] as any;
    expect(open.query.scopeCountyIds).toBeUndefined();
  });

  it("the export worker applies the scope it was given", async () => {
    await buildPaymentFile({ scopeCountyIds: String(CHESTERFIELD), scopePrivatePay: "0" });
    expect(callsOf("Payment.find")[0].args[0]).toEqual({ bookingId: { $in: [IN_TRIP] } });
    await buildPaymentFile({});
    expect(callsOf("Payment.find")[1].args[0]).toEqual({});
  });
});

describe("reports", () => {
  it("lists only reports on in-scope trips", async () => {
    await ReportsServices.getAllReportsFromDB({}, scoped);
    expect(callsOf("Reports.find")[0].args[0]).toEqual({
      $and: [{ tripId: { $in: [IN_TRIP] } }],
    });
    await ReportsServices.getAllReportsFromDB({}, admin);
    expect(callsOf("Reports.find")[1].args[0]).toEqual({});
  });

  it("a report on another Funding Source's trip answers 404", async () => {
    reportTrip = OUT_TRIP;
    for (const run of [
      () => ReportsServices.getReportByIdFromDB(REPORT, scoped),
      () => ReportsServices.updateReportInDB(REPORT, { reportStatus: "resolved" } as any, scoped),
      () => ReportsServices.deleteReportFromDB(REPORT, scoped),
    ]) {
      await expect(run()).rejects.toMatchObject({ statusCode: 404, message: "Report not found" });
    }
  });

  it("a report on an in-scope trip opens normally", async () => {
    await expect(ReportsServices.getReportByIdFromDB(REPORT, scoped)).resolves.toMatchObject({
      _id: REPORT,
    });
  });

  it("staff can't file a report on another Funding Source's trip", async () => {
    await expect(
      ReportsServices.createReportIntoDB(scoped, {
        tripId: OUT_TRIP,
        userId: RIDER,
        reason: "late",
      } as any),
    ).rejects.toMatchObject({ statusCode: 404, message: "Trip not found" });
    expect(reportsCreate).not.toHaveBeenCalled();

    await ReportsServices.createReportIntoDB(scoped, {
      tripId: IN_TRIP,
      userId: RIDER,
      reason: "late",
    } as any);
    expect(reportsCreate).toHaveBeenCalledTimes(1);
  });

  it("riders and drivers file reports on their own trips as before", async () => {
    await ReportsServices.createReportIntoDB({ id: DRIVER, role: "DRIVER" } as any, {
      tripId: OUT_TRIP,
      userId: RIDER,
      reason: "late",
    } as any);
    expect(bookingExists).not.toHaveBeenCalled();
    expect(reportsCreate).toHaveBeenCalledTimes(1);
  });
});

describe("trip activity", () => {
  it("shows a scoped user only in-scope trips' steps", async () => {
    await TripActivityServices.getTripActivitiesFromDB({ limit: "5" }, scoped);
    const filter = callsOf("TripActivity.find")[0].args[0];
    expect(filter.$and).toEqual([{ bookingId: { $in: [IN_TRIP] } }]);
    expect(activityCount.mock.calls[0][0]).toBe(filter);
  });

  it("is unchanged for unscoped users", async () => {
    await TripActivityServices.getTripActivitiesFromDB({}, admin);
    expect(callsOf("TripActivity.find")[0].args[0]).toEqual({});
    expect(activityDistinct).not.toHaveBeenCalled();
  });
});
