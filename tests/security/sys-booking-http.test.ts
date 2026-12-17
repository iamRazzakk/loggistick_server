// System review, booking module: controller + route level checks.

const routeRoles: Record<string, string[][]> = {};
let currentRoles: string[] = [];
jest.mock("../../src/app/middlewares/auth", () => ({
  __esModule: true,
  default: (...roles: string[]) => {
    currentRoles = roles;
    const mw: any = (_req: any, _res: any, next: any) => next();
    mw.roles = roles;
    return mw;
  },
}));
jest.mock("../../src/app/middlewares/checkDispatcherRoute", () => ({
  __esModule: true,
  default: (path: string) => {
    const mw: any = (_req: any, _res: any, next: any) => next();
    mw.dispatcherRoute = path;
    return mw;
  },
  requireDispatcherAction: (action: string, path: string) => {
    const mw: any = (_req: any, _res: any, next: any) => next();
    mw.dispatcherRoute = path;
    mw.dispatcherAction = action;
    return mw;
  },
  dispatcherCan: async () => true,
}));
const calculateTotalTripPrice = jest.fn(async (..._a: any[]) => ({ passengerCoPay: 1, zone: "inside" }));
const evaluateContractRules = jest.fn(async (_i: any) => ({
  county: { _id: "c1", eligibility: {} },
  zone: "inside",
  violations: [],
}));
const getScheduledBookingsFromDB = jest.fn(async (..._a: any[]) => []);
jest.mock("../../src/app/modules/booking/booking.service", () => ({
  BookingServices: {
    calculateTotalTripPrice: (...a: any[]) => calculateTotalTripPrice(...a),
    getScheduledBookingsFromDB: (...a: any[]) => getScheduledBookingsFromDB(...a),
  },
}));
jest.mock("../../src/app/modules/booking/booking.contractRules", () => ({
  evaluateContractRules: (i: any) => evaluateContractRules(i),
}));
jest.mock("../../src/helpers/sendDownload", () => ({ sendDownload: jest.fn() }));
jest.mock("../../src/app/modules/appApi", () => ({ pickupAppointmentError: () => "" }));

import { BookingController } from "../../src/app/modules/booking/booking.controller";
import { BookingRoutes } from "../../src/app/modules/booking/booking.route";

void routeRoles;
void currentRoles;

const run = async (handler: any, req: any) => {
  const res: any = { status: () => res, json: () => res };
  await new Promise<void>((resolve, reject) =>
    Promise.resolve(handler(req, res, (e: any) => (e ? reject(e) : resolve()))).then(() => resolve()),
  );
};

const RIDER = { id: "64b7f0c2a1b2c3d4e5f60001", role: "USER" };
const ADMIN = { id: "64b7f0c2a1b2c3d4e5f6a001", role: "SUPER_ADMIN" };

describe("POST /booking/calculate-price", () => {
  const body = {
    pickup: [1, 1],
    dropoff: [2, 2],
    countyId: "64b7f0c2a1b2c3d4e5f6c999",
    userId: "64b7f0c2a1b2c3d4e5f60002",
    adminOverride: true,
    adminOverrideReason: "x",
  };

  it("rider can't price under another county or with admin override", async () => {
    await run(BookingController.calculateTotalTripPrice, { body, user: RIDER });
    const args = calculateTotalTripPrice.mock.calls[0];
    expect(args[5]).toBeUndefined(); // countyId
    expect(args[6]).toBe(RIDER.id); // userId
    expect(args[11]).toBe(false); // adminOverride
  });

  it("staff keeps county + override", async () => {
    calculateTotalTripPrice.mockClear();
    await run(BookingController.calculateTotalTripPrice, { body, user: ADMIN });
    const args = calculateTotalTripPrice.mock.calls[0];
    expect(args[5]).toBe(body.countyId);
    expect(args[11]).toBe(true);
  });
});

describe("POST /booking/check-rules", () => {
  it("rider is checked against their own county, not one they pick", async () => {
    await run(BookingController.checkContractRules, {
      body: { pickup: [1, 1], dropoff: [2, 2], countyId: "64b7f0c2a1b2c3d4e5f6c999" },
      user: RIDER,
    });
    expect(evaluateContractRules.mock.calls[0][0].countyId).toBeUndefined();
    expect(evaluateContractRules.mock.calls[0][0].userId).toBe(RIDER.id);
  });
});

describe("GET /booking/scheduled", () => {
  it("controller passes the caller so the service can scope drivers", async () => {
    const DRIVER = { id: "64b7f0c2a1b2c3d4e5f60003", role: "DRIVER" };
    await run(BookingController.getScheduledBookings, { query: {}, user: DRIVER });
    expect(getScheduledBookingsFromDB.mock.calls[0][1]).toEqual(DRIVER);
  });
});

describe("routes", () => {
  const layerFor = (path: string, method: string) => {
    const layer = (BookingRoutes as any).stack.find((l: any) => l.route?.path === path);
    return layer.route.stack.filter((s: any) => s.method === method).map((s: any) => s.handle);
  };

  it("GET /booking (all pending bookings of every rider) is staff-only and scope-checked", () => {
    const handlers = layerFor("/", "get");
    const roles = handlers.find((h: any) => h.roles)?.roles ?? [];
    expect(roles).not.toContain("DRIVER");
    expect(roles).not.toContain("USER");
    expect(handlers.some((h: any) => h.dispatcherRoute === "/bookings")).toBe(true);
  });
});
