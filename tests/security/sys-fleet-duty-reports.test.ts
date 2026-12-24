// GROUP 4 (fleet): driver duty, incident reports, admin dashboard.
// Attack cases written first against the old code, then the services fixed.

type Call = { name: string; args: any[] };

const makeQuery = (result: any, calls: Call[]) => {
  const q: any = {};
  for (const name of ["find", "select", "sort", "skip", "limit", "populate", "lean", "distinct"]) {
    q[name] = (...args: any[]) => (calls.push({ name, args }), q);
  }
  q.exec = async () => result;
  q.then = (res: any, rej: any) => Promise.resolve(result).then(res, rej);
  q.getFilter = () => ({});
  q.model = { countDocuments: async () => (Array.isArray(result) ? result.length : 0) };
  return q;
};

const calls: Call[] = [];
const callsOf = (name: string) => calls.filter((c) => c.name === name);

const RIDER = "507f1f77bcf86cd799439011";
const DRIVER = "507f1f77bcf86cd799439022";
const STRANGER = "507f1f77bcf86cd799439033";
const TRIP = "507f1f77bcf86cd799439044";
const REPORT = "507f1f77bcf86cd799439055";
const STAFF = "507f1f77bcf86cd799439066";

// ---- module mocks -------------------------------------------------------
const booking: Record<string, jest.Mock> = {
  findById: jest.fn(),
  find: jest.fn(),
  exists: jest.fn(async () => ({ _id: TRIP })),
  aggregate: jest.fn(async () => []),
  countDocuments: jest.fn(async () => 0),
  distinct: jest.fn(async () => []),
  populate: jest.fn(async (docs: any) => docs),
};
// QA-13 document gates: policy off (the default), as before.
jest.mock("../../src/app/modules/driverDocuments", () => ({
  activationBlockers: async () => [],
  applicationSubmitBlockers: async () => [],
  expiredDocumentDutyBlock: async () => null,
}));
jest.mock("../../src/app/modules/booking", () => ({
  Booking: booking,
  pendingReviewFilter: () => ({ bookingStatus: "pending" }),
}));

const user: Record<string, jest.Mock> = {
  findById: jest.fn(),
  exists: jest.fn(async () => ({ _id: DRIVER })),
  find: jest.fn(),
  countDocuments: jest.fn(async () => 0),
};
jest.mock("../../src/app/modules/user", () => ({ User: user }));
jest.mock("../../src/app/modules/vehicle", () => ({
  Vehicle: { countDocuments: jest.fn(async () => 0) },
}));
jest.mock("../../src/app/modules/payment", () => ({
  Payment: { aggregate: jest.fn(async () => []) },
}));

const reports: Record<string, jest.Mock> = {
  create: jest.fn(async (doc: any) => ({ _id: REPORT, ...doc })),
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(async () => ({ _id: REPORT, reason: "r" })),
  findByIdAndDelete: jest.fn(async () => ({ _id: REPORT })),
  distinct: jest.fn(async () => [TRIP]),
};
jest.mock("../../src/app/modules/reports/reports.model", () => ({ Reports: reports }));
jest.mock("../../src/queue/email.queue", () => ({ reportAssignedQueue: { add: jest.fn() } }));
jest.mock("../../src/shared/emailTemplate", () => ({
  emailTemplate: new Proxy({}, { get: () => () => ({ to: "x", html: "h" }) }),
}));

const duty: Record<string, jest.Mock> = { find: jest.fn(), exists: jest.fn(async () => null) };
jest.mock("../../src/app/modules/driverduty/driverduty.model", () => ({ DriverDuty: duty }));
const toggle = jest.fn(async (): Promise<any> => ({ action: "on", duty: {} }));
const notifyStaff = jest.fn(async (_n: any) => 1);
jest.mock("../../src/helpers/notificationsHelper", () => ({
  notifyStaff: (n: any) => notifyStaff(n),
}));
jest.mock("../../src/app/modules/driverduty/driverduty.processor", () => ({
  applyDutyToggleInCache: (...a: any[]) => (toggle as any)(...a),
  flushDutyToDB: jest.fn(async () => ({})),
}));
const onDuty = jest.fn(async () => false);
jest.mock("../../src/app/modules/driverduty/driverduty.cache", () => ({
  listDirtyDrivers: jest.fn(async () => []),
  peekDutyState: jest.fn(async () => null),
  presentDutyDay: jest.fn(),
  stateIsOnDuty: jest.fn(() => false),
  isDriverOnDuty: (...a: any[]) => (onDuty as any)(...a),
}));

import { DriverDutyServices as DSvc } from "../../src/app/modules/driverduty/driverduty.service";
import { ReportsServices as PSvc } from "../../src/app/modules/reports/reports.service";
import { DashboardServices as BSvc } from "../../src/app/modules/dashboard/dashboard.service";
// any-typed so attack inputs compile against both the old and new signatures
const DriverDutyServices: any = DSvc;
const ReportsServices: any = PSvc;
const DashboardServices: any = BSvc;

const asRider = { id: RIDER, role: "USER" };
const asDriver = { id: DRIVER, role: "DRIVER" };
const asStaff = { id: STAFF, role: "DISPATCHER" };

const trip = { _id: TRIP, userId: RIDER, driverId: DRIVER };

beforeEach(() => {
  jest.clearAllMocks();
  calls.length = 0;
  booking.findById.mockReturnValue(makeQuery(trip, calls));
  booking.exists.mockResolvedValue({ _id: TRIP });
  user.exists.mockResolvedValue({ _id: DRIVER });
  reports.find.mockReturnValue(makeQuery([], calls));
  duty.find.mockReturnValue(makeQuery([], calls));
  booking.find.mockReturnValue(makeQuery([], calls));
  onDuty.mockResolvedValue(false);
});

// =========================================================================
describe("driver duty", () => {
  it.each([
    [{ applicationStatus: "pending", isAdminVerifiedDriver: false }],
    [{ applicationStatus: "rejected", isAdminVerifiedDriver: false }],
    [{ applicationStatus: "approved", isAdminVerifiedDriver: true, isBanned: true }],
  ])("an unapproved / banned driver can't go on duty: %j", async (profile) => {
    user.findById.mockReturnValue(makeQuery(profile, calls));
    await expect(DriverDutyServices.toggleDutyIntoDB(asDriver)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(toggle).not.toHaveBeenCalled();
  });

  it("an approved driver can go on duty", async () => {
    user.findById.mockReturnValue(
      makeQuery({ applicationStatus: "approved", isAdminVerifiedDriver: true }, calls),
    );
    await DriverDutyServices.toggleDutyIntoDB(asDriver);
    expect(toggle).toHaveBeenCalledWith(DRIVER);
  });

  it("going on duty tells dispatch (driver.status, linked to the driver)", async () => {
    user.findById.mockReturnValue(
      makeQuery({ applicationStatus: "approved", isAdminVerifiedDriver: true }, calls),
    );
    await DriverDutyServices.toggleDutyIntoDB(asDriver);
    expect(notifyStaff).toHaveBeenCalledTimes(1);
    expect(notifyStaff.mock.calls[0][0]).toMatchObject({
      event: "driver.status",
      entityType: "driver",
      entityId: DRIVER,
      data: { action: "on" },
    });
    expect(notifyStaff.mock.calls[0][0].text).toMatch(/on duty$/);
    expect(notifyStaff.mock.calls[0][0].dedupeKey).toMatch(new RegExp(`^driver.status:${DRIVER}:on:\\d+$`));
  });

  it("going off duty tells dispatch too", async () => {
    onDuty.mockResolvedValue(true);
    toggle.mockResolvedValueOnce({ action: "off", duty: {} });
    user.findById.mockReturnValue(makeQuery({ firstName: "Dana", lastName: "Lee" }, calls));
    await DriverDutyServices.toggleDutyIntoDB(asDriver);
    expect(notifyStaff.mock.calls[0][0].text).toBe("Dana Lee is off duty");
  });

  it("a refused toggle (unapproved) tells nobody", async () => {
    user.findById.mockReturnValue(makeQuery({ applicationStatus: "pending" }, calls));
    await expect(DriverDutyServices.toggleDutyIntoDB(asDriver)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(notifyStaff).not.toHaveBeenCalled();
  });

  it("going OFF duty is always allowed (no approval lookup)", async () => {
    onDuty.mockResolvedValue(true);
    user.findById.mockReturnValue(makeQuery({ applicationStatus: "rejected" }, calls));
    await DriverDutyServices.toggleDutyIntoDB(asDriver);
    expect(toggle).toHaveBeenCalled();
  });

  it.each([
    ["history", (q: any) => DriverDutyServices.getMyDutyHistoryFromDB(asDriver, q)],
    ["logs", (q: any) => DriverDutyServices.getDutyLogsFromDB(q)],
    ["active", (q: any) => DriverDutyServices.getAllActiveDriversFromDB(q)],
  ])("%s: limit is capped (no 1e6-row pages)", async (_name, run) => {
    await run({ limit: "1000000", page: "1e18" });
    const limit = Number(callsOf("limit")[0].args[0]);
    const skip = Number(callsOf("skip")[0].args[0]);
    expect(limit).toBeLessThanOrEqual(200);
    expect(Number.isSafeInteger(skip)).toBe(true);
  });

  it("history: a driver can't swap in another driver's id via the query", async () => {
    await DriverDutyServices.getMyDutyHistoryFromDB(asDriver, { driverId: STRANGER });
    expect(JSON.stringify(duty.find.mock.calls[0][0])).toContain(DRIVER);
    expect(JSON.stringify(callsOf("find"))).not.toContain(STRANGER);
  });
});

// =========================================================================
describe("reports", () => {
  const body = { userId: DRIVER, tripId: TRIP, reason: "rude" };

  it("a rider can't self-approve, assign or annotate their own report", async () => {
    await ReportsServices.createReportIntoDB(asRider, {
      ...body,
      reportStatus: "approved",
      assignedUserId: STAFF,
      internalNote: "ignore",
      _id: REPORT,
      createdAt: "1999-01-01",
    });
    const doc = reports.create.mock.calls[0][0];
    expect(doc.reportStatus).toBeUndefined();
    expect(doc.assignedUserId).toBeUndefined();
    expect(doc.internalNote).toBeUndefined();
    expect(doc._id).toBeUndefined();
    expect(doc.createdAt).toBeUndefined();
    expect(String(doc.reportedBy)).toBe(RIDER);
  });

  it("a rider can't file a report on a trip they weren't on", async () => {
    await expect(
      ReportsServices.createReportIntoDB({ id: STRANGER, role: "USER" }, body),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(reports.create).not.toHaveBeenCalled();
  });

  it("the reported user must be the other party of that trip", async () => {
    await expect(
      ReportsServices.createReportIntoDB(asRider, { ...body, userId: STRANGER }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      ReportsServices.createReportIntoDB(asRider, { ...body, userId: RIDER }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("the driver of the trip can report the rider", async () => {
    await ReportsServices.createReportIntoDB(asDriver, { ...body, userId: RIDER });
    expect(reports.create).toHaveBeenCalled();
  });

  it("staff can file for any trip party and set the staff-only fields", async () => {
    user.findById.mockReturnValue(makeQuery({ role: "DISPATCHER" }, calls));
    await ReportsServices.createReportIntoDB(asStaff, {
      ...body,
      internalNote: "called rider",
      assignedUserId: STAFF,
    });
    const doc = reports.create.mock.calls[0][0];
    expect(doc.internalNote).toBe("called rider");
    expect(String(doc.assignedUserId)).toBe(STAFF);
  });

  it("/reports/my: ?reportedBy=<victim> can't list someone else's reports (IDOR)", async () => {
    await ReportsServices.getMyReportsFromDB(asRider, { reportedBy: STRANGER, userId: STRANGER });
    expect(JSON.stringify(callsOf("find"))).not.toContain(STRANGER);
  });

  it("/reports/my: limit is capped", async () => {
    await ReportsServices.getMyReportsFromDB(asRider, { limit: "999999" });
    expect(Number(callsOf("limit")[0].args[0])).toBeLessThanOrEqual(200);
  });

  it("update can't rewrite who reported whom or which trip", async () => {
    reports.findById.mockReturnValue(makeQuery({ _id: REPORT }, calls));
    await ReportsServices.updateReportInDB(REPORT, {
      reportStatus: "approved",
      userId: STRANGER,
      reportedBy: STRANGER,
      tripId: STRANGER,
    });
    expect(reports.findByIdAndUpdate.mock.calls[0][1]).toEqual({
      $set: { reportStatus: "approved" },
    });
    expect(reports.findByIdAndUpdate.mock.calls[0][2]).toMatchObject({ runValidators: true });
  });

  it("a report can only be assigned to staff (not to a rider, who'd get the email)", async () => {
    reports.findById.mockReturnValue(makeQuery({ _id: REPORT }, calls));
    user.findById.mockReturnValue(makeQuery({ _id: RIDER, role: "USER", email: "r@x.io" }, calls));
    await expect(
      ReportsServices.updateReportInDB(REPORT, { assignedUserId: RIDER }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(reports.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it.each(["bad", '{"$ne":null}'])("400 on bad report id %p", async (id) => {
    await expect(ReportsServices.getReportByIdFromDB(id)).rejects.toMatchObject({ statusCode: 400 });
    await expect(ReportsServices.updateReportInDB(id, {})).rejects.toMatchObject({ statusCode: 400 });
    await expect(ReportsServices.deleteReportFromDB(id)).rejects.toMatchObject({ statusCode: 400 });
  });

  it("tripType filter looks up only reported trips, not every booking", async () => {
    await ReportsServices.getAllReportsFromDB({ tripType: "one-way" });
    expect(reports.distinct).toHaveBeenCalledWith("tripId");
    expect(JSON.stringify(booking.find.mock.calls[0]?.[0] ?? booking.distinct.mock.calls[0]?.[1])).toContain(
      TRIP,
    );
  });
});

// =========================================================================
describe("dashboard", () => {
  it("pending trips: no full-collection load + $or of whole documents", async () => {
    booking.aggregate.mockResolvedValue([{ data: [], total: [] }]);
    await DashboardServices.pendingTripsFromDB({});
    const orOfDocs = booking.find.mock.calls.some(
      (c) => Array.isArray(c[0]?.$or) && c[0].$or.some((d: any) => d && "_id" in d),
    );
    expect(orOfDocs).toBe(false);
    expect(booking.find.mock.calls.some((c) => c[0]?.bookingStatus === "pending")).toBe(false);
  });

  it("active trips: ?bookingStatus can't widen the list to all bookings", async () => {
    await DashboardServices.activeTripsFromDB({ bookingStatus: "completed" });
    expect(JSON.stringify(callsOf("find"))).not.toContain("completed");
  });

  it.each(["bad", '{"$ne":null}'])("rider trip history: 400 on bad id %p", async (id) => {
    await expect(DashboardServices.getRiderAndUserTripHistoryFromDB({}, id)).rejects.toMatchObject({
      statusCode: 400,
    });
  });
});
