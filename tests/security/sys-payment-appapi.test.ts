// GROUP 5 — rider/driver app API, payments list, bank card, scheduled. Attack cases first.

const A = "507f1f77bcf86cd799439011";
const B = "507f1f77bcf86cd799439022";

type Call = { name: string; args: any[] };
const chain = (rows: any, calls: Call[]) => {
  const q: any = {};
  for (const n of ["find", "select", "sort", "skip", "limit", "populate", "lean"]) {
    q[n] = (...args: any[]) => (calls.push({ name: n, args }), q);
  }
  q.exec = async () => rows;
  q.then = (res: any, rej: any) => Promise.resolve(rows).then(res, rej);
  q.getFilter = () => ({});
  q.model = { countDocuments: async () => (Array.isArray(rows) ? rows.length : 0) };
  return q;
};

// ---------- booking ----------
let bookingRows: any[] = [];
let bookingFindOneRow: any = null;
const bookingCalls: Call[] = [];
const bookingAggregate = jest.fn(async () => [] as any[]);
const bookingCount = jest.fn(async () => 0);
const bookingFindById = jest.fn();
jest.mock("../../src/app/modules/booking", () => ({
  showReturnLegTime: async () => {},
  Booking: {
    find: (...args: any[]) => (bookingCalls.push({ name: "Booking.find", args }), chain(bookingRows, bookingCalls)),
    findOne: (...args: any[]) => (
      bookingCalls.push({ name: "Booking.findOne", args }), chain(bookingFindOneRow, bookingCalls)
    ),
    findById: (...a: any[]) => bookingFindById(...a),
    aggregate: (...a: any[]) => (bookingAggregate as any)(...a),
    countDocuments: (...a: any[]) => {
      (bookingCount as any)(...a);
      const p: any = Promise.resolve(0);
      p.lean = () => p;
      p.exec = () => p;
      return p;
    },
  },
  presentBookingForViewer: (b: any) => b,
  countyIdsFromQuery: () => [],
}));
const ratingAggregate = jest.fn(async () => [{ avg: 4.5 }]);
const ratingFind = jest.fn();
jest.mock("../../src/app/modules/driverrating", () => ({
  Driverrating: {
    aggregate: (...a: any[]) => (ratingAggregate as any)(...a),
    find: (...a: any[]) => ratingFind(...a),
  },
}));
jest.mock("../../src/app/modules/serviceAndTariff", () => ({
  County: { find: () => ({ select: () => ({ lean: async () => [] }) }) },
}));

// ---------- payment ----------
const paymentAggregate = jest.fn(async () => [{ total: 30.5 }]);
const paymentFind = jest.fn();
const paymentCalls: Call[] = [];
jest.mock("../../src/app/modules/payment/payment.model", () => ({
  Payment: {
    aggregate: (...a: any[]) => (paymentAggregate as any)(...a),
    find: (...args: any[]) => {
      paymentFind(...args);
      return chain([], paymentCalls);
    },
  },
}));
jest.mock("../../src/helpers/runExportJob", () => ({ runExportJob: jest.fn() }));
jest.mock("../../src/queue/export.queue", () => ({ EXPORT_PAYMENTS_JOB: "x" }));

// ---------- bank card ----------
let cardRow: any = null;
const cardCreate = jest.fn(async (d: any) => ({ ...d, toObject: () => d }));
const cardUpdate = jest.fn();
const cardSelect = jest.fn();
jest.mock("../../src/app/modules/bankcard/bankcard.model", () => ({
  Bankcard: {
    findOne: () => ({
      select: (s: any) => (cardSelect(s), { lean: async () => cardRow }),
      lean: async () => cardRow,
    }),
    create: (...a: any[]) => (cardCreate as any)(...a),
    findByIdAndUpdate: (...a: any[]) => cardUpdate(...a),
  },
}));

import { AppApiBookingService } from "../../src/app/modules/appApi/apiBooking/booking.service";
import { PaymentServices } from "../../src/app/modules/payment/payment.service";
import { BankcardServices } from "../../src/app/modules/bankcard/bankcard.service";
import { ScheduledServices } from "../../src/app/modules/scheduled/scheduled.service";

const driver = { id: A, role: "DRIVER" };
const rider = { id: A, role: "USER" };

beforeEach(() => {
  jest.clearAllMocks();
  bookingRows = [];
  bookingFindOneRow = null;
  bookingCalls.length = 0;
  paymentCalls.length = 0;
  cardRow = null;
});

describe("app API bookings", () => {
  it("driver /current: ?driverId / ?serviceDate can't override the scope (IDOR)", async () => {
    await AppApiBookingService.getDriverCurrentBookingFromDB(driver, {
      driverId: B,
      serviceDate: "2020-01-01",
      bookingStatus: "cancelled",
      userId: B,
    });
    const base = bookingCalls.find((c) => c.name === "Booking.find")!.args[0];
    expect(String(base.driverId)).toBe(A);
    // no second .find() merged from the query string
    expect(bookingCalls.filter((c) => c.name === "find")).toHaveLength(0);
  });

  it("driver /current: limit is capped", async () => {
    const { meta } = await AppApiBookingService.getDriverCurrentBookingFromDB(driver, { limit: "1e9" });
    expect(meta.limit).toBe(50);
  });

  it("booking details: bad id -> 400 without a DB call", async () => {
    await expect(
      AppApiBookingService.getMyBookingDetailsDataFromDB(rider, "{\"$ne\":null}"),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(bookingFindById).not.toHaveBeenCalled();
  });

  it("upcoming: reads only the earliest day and returns its first pickup (was: whole future + random [0])", async () => {
    bookingFindOneRow = { serviceDate: "2026-12-05" };
    bookingRows = [
      { _id: "late", serviceDate: "2026-12-05", pickupTime: "3:00 PM" },
      { _id: "early", serviceDate: "2026-12-05", pickupTime: "9:00 AM" },
    ];
    const result: any = await AppApiBookingService.getAllUpcomingBookingsFromDB(rider);
    expect(result._id).toBe("early");
    const dayQuery = bookingCalls.filter((c) => c.name === "Booking.find").slice(-1)[0].args[0];
    expect(dayQuery.serviceDate).toBe("2026-12-05");
    const populate = bookingCalls.find((c) => c.name === "populate")!.args[0];
    expect(populate.select).toContain("contact");
  });

  it("rider today: driver rating averaged in the DB, not by loading every rating", async () => {
    bookingRows = [{ _id: "b1", pickupTime: "9:00 AM", driverId: { _id: B } }];
    const result: any = await AppApiBookingService.getUserOnGoingBookingTodayFromDB(rider);
    expect(ratingFind).not.toHaveBeenCalled();
    expect(ratingAggregate).toHaveBeenCalledTimes(1);
    expect(result.driverId.driverRating).toBe(4.5);
  });

  it("driver next trips: only the next 3 service days are loaded", async () => {
    bookingAggregate.mockResolvedValue([{ _id: "2026-12-03" }, { _id: "2026-12-04" }]);
    await AppApiBookingService.getDriverNextTripFromDB(driver);
    const pipeline = (bookingAggregate.mock.calls[0] as any[])[0];
    expect(pipeline).toEqual(expect.arrayContaining([{ $limit: 3 }]));
    const next = bookingCalls.filter((c) => c.name === "Booking.find").slice(-1)[0].args[0];
    expect(next.serviceDate).toEqual({ $in: ["2026-12-03", "2026-12-04"] });
  });
});

describe("payments", () => {
  it("overview sums in the DB (was: load every payment into memory)", async () => {
    await expect(PaymentServices.getPaymentOverViewFromDB()).resolves.toBe(30.5);
    expect(paymentFind).not.toHaveBeenCalled();
  });

  it("list: limit capped at 100", async () => {
    await PaymentServices.getAllPaymentsFromDB({ limit: "100000" });
    expect(paymentCalls.find((c) => c.name === "limit")!.args[0]).toBe(100);
  });
});

describe("bank card (PCI)", () => {
  const input = {
    cardNumber: "4242 4242 4242 4242",
    cardCvv: "123",
    cardExpirationDate: "12/30",
    cardHolderName: "Jane",
    zipCode: 12345,
    userId: B,
    role: "SUPER_ADMIN",
  };

  it("never stores the CVV or the full card number", async () => {
    const saved: any = await BankcardServices.createBankCard({ id: A } as any, { ...input } as any);
    const doc = cardCreate.mock.calls[0][0];
    expect(doc.cardCvv).toBeUndefined();
    expect(doc.cardNumber).toBe("**** **** **** 4242");
    expect(String(doc.userId)).toBe(A);
    expect(doc.role).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain("123\"");
  });

  it.each(["abc", "1234", "4242 4242 4242 4242 4242 4242"])("rejects card number %p", async (cardNumber) => {
    await expect(
      BankcardServices.createBankCard({ id: A } as any, { ...input, cardNumber } as any),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("legacy rows are returned masked and without CVV", async () => {
    cardRow = { cardNumber: "4242424242424242", cardCvv: "999", cardHolderName: "J" };
    const card: any = await BankcardServices.getBankCard({ id: A } as any);
    expect(card.cardNumber).toBe("**** **** **** 4242");
    expect(card.cardCvv).toBeUndefined();
  });
});

describe("scheduled", () => {
  it("onboarding counts in one aggregate (was 5 countDocuments)", async () => {
    bookingAggregate.mockResolvedValue([
      { _id: "assigned", count: 2 },
      { _id: "completed", count: 1 },
      { _id: "pending", count: 4 },
    ]);
    const result = await ScheduledServices.getTodayScheduledTripsOnboardingFromDB();
    expect(bookingCount).not.toHaveBeenCalled();
    expect(bookingAggregate).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      todayTotalTrips: 7,
      todayAssignedStatusTrips: 2,
      todayInProgressStatusTrips: 0,
      todayCompletedStatusTrips: 1,
      todayCancelledStatusTrips: 0,
    });
  });

  it("schedule list: limit capped at 200", async () => {
    await ScheduledServices.getAllBookingScheduledTodayFromDB({ limit: "100000" });
    expect(bookingCalls.find((c) => c.name === "limit")!.args[0]).toBe(200);
  });
});
