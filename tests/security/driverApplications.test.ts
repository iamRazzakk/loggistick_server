// Driver applications module: GET /applications/drivers (admin + dispatcher)
// and PATCH /applications/:id (super admin). Attack cases written first, then
// the service was fixed until they pass.

type Call = { name: string; args: any[] };

/** Chainable fake of a Mongoose query that records every call. */
const makeQuery = (rows: any[], calls: Call[]) => {
  const q: any = {};
  for (const name of ["find", "select", "sort", "skip", "limit", "populate", "lean"]) {
    q[name] = (...args: any[]) => (calls.push({ name, args }), q);
  }
  q.exec = async () => rows;
  q.then = (res: any, rej: any) => Promise.resolve(rows).then(res, rej);
  q.getFilter = () => ({});
  q.model = { countDocuments: async () => rows.length };
  return q;
};

let userRows: any[] = [];
let userCalls: Call[] = [];
let assignRows: any[] = [];
let assignCalls: Call[] = [];
const findOneAndUpdate = jest.fn();

// QA-13 document gates: policy off (the default), as before.
const activationBlockers = jest.fn(async (_id: string): Promise<any[]> => []);
jest.mock("../../src/app/modules/driverDocuments", () => ({
  activationBlockers: (id: string) => activationBlockers(id),
  applicationSubmitBlockers: async () => [],
  expiredDocumentDutyBlock: async () => null,
}));
jest.mock("../../src/app/modules/user", () => ({
  User: {
    find: (...args: any[]) => {
      userCalls.push({ name: "User.find", args });
      return makeQuery(userRows, userCalls);
    },
    findOneAndUpdate: (...a: any[]) => findOneAndUpdate(...a),
    findByIdAndUpdate: (...a: any[]) => findOneAndUpdate(...a),
  },
}));
let tripRows: any[] = [];
const tripAggregate = jest.fn(async (..._a: any[]) => tripRows);
jest.mock("../../src/app/modules/booking", () => ({
  Booking: { aggregate: (...a: any[]) => tripAggregate(...a) },
}));
jest.mock("../../src/app/modules/vehicleassign", () => ({
  VehicleAssign: {
    find: (...args: any[]) => {
      assignCalls.push({ name: "VehicleAssign.find", args });
      return makeQuery(assignRows, assignCalls);
    },
  },
}));

const sendNotifications = jest.fn(async (_n: any) => ({}));
const sendPushNotification = jest.fn(async (_p: any) => undefined);
jest.mock("../../src/helpers/notificationsHelper", () => ({
  sendNotifications: (n: any) => sendNotifications(n),
  sendPushNotification: (p: any) => sendPushNotification(p),
}));
const sendEmail = jest.fn(async (_e: any) => undefined);
jest.mock("../../src/helpers/emailHelper", () => ({
  emailHelper: { sendEmail: (e: any) => sendEmail(e) },
}));
const endDutyIfOnDuty = jest.fn(async (_id: string) => true);
jest.mock("../../src/app/modules/driverduty", () => ({
  endDutyIfOnDuty: (id: string) => endDutyIfOnDuty(id),
}));

import { ApplicationsServices } from "../../src/app/modules/applications/applications.service";

const SENSITIVE = [
  "password",
  "tokenVersion",
  "fcmToken",
  "stripeCustomerId",
  "stripeDefaultPaymentMethodId",
  "socialId",
  "accessScope",
];

const callsOf = (calls: Call[], name: string) => calls.filter((c) => c.name === name);
const projectionOf = (calls: Call[]) =>
  callsOf(calls, "select")
    .map((c) => String(c.args[0]))
    .join(" ");
const sortOf = (calls: Call[]) => String(callsOf(calls, "sort").slice(-1)[0]?.args[0] ?? "");

beforeEach(() => {
  userRows = [];
  userCalls = [];
  assignRows = [];
  assignCalls = [];
  findOneAndUpdate.mockReset();
  sendNotifications.mockClear();
  sendPushNotification.mockClear();
  sendEmail.mockClear();
  endDutyIfOnDuty.mockClear();
});

describe("GET /applications/drivers", () => {
  it("never returns tokens / Stripe ids / FCM token to a dispatcher", async () => {
    await ApplicationsServices.getAllDriverFromDB({});
    const projection = projectionOf(userCalls);
    for (const field of SENSITIVE) {
      expect(projection).toContain(`-${field}`);
    }
  });

  it.each([
    "fcmToken",
    "-stripeCustomerId",
    "socialId",
    "password",
    "tokenVersion",
    "driverData.licenseNumber",
    "createdAt fcmToken",
  ])("rejects sort on a hidden field (ordering oracle): %s", async (sort) => {
    await ApplicationsServices.getAllDriverFromDB({ sort });
    const used = sortOf(userCalls);
    expect(used).not.toMatch(/fcmToken|stripe|socialId|password|tokenVersion|license/);
    expect(used).toMatch(/createdAt/);
  });

  it("keeps an allowed sort and adds a stable _id tie-breaker", async () => {
    await ApplicationsServices.getAllDriverFromDB({ sort: "firstName" });
    expect(sortOf(userCalls)).toBe("firstName _id");
  });

  it("caps page so skip cannot explode (deep-pagination DoS)", async () => {
    await ApplicationsServices.getAllDriverFromDB({ page: "1e18", limit: "200" });
    const skip = Number(callsOf(userCalls, "skip")[0].args[0]);
    expect(Number.isSafeInteger(skip)).toBe(true);
    expect(skip).toBeLessThanOrEqual(200_000);
  });

  it.each([
    [{ limit: "100000" }, 200],
    [{ limit: "-5" }, 10],
    [{ limit: "abc" }, 10],
    [{ limit: ["1", "2"] }, 10],
  ])("bounds limit %j -> %i", async (query, expected) => {
    await ApplicationsServices.getAllDriverFromDB(query);
    expect(callsOf(userCalls, "limit")[0].args[0]).toBe(expected);
  });

  it("ignores operator / array search terms (NoSQL injection)", async () => {
    await ApplicationsServices.getAllDriverFromDB({ searchTerm: { $ne: null } });
    await ApplicationsServices.getAllDriverFromDB({ searchTerm: ["a", "b"] });
    // only the base filter: no $or search clause was added
    expect(callsOf(userCalls, "find")).toHaveLength(0);
  });

  it("only lists approved + verified drivers, whatever the query says", async () => {
    await ApplicationsServices.getAllDriverFromDB({
      role: "SUPER_ADMIN",
      applicationStatus: "pending",
      isAdminVerifiedDriver: "false",
    });
    expect(userCalls[0].args[0]).toEqual({
      role: "DRIVER",
      isAdminVerifiedDriver: true,
      applicationStatus: "approved",
    });
  });

  it("does one batched assignment query (no N+1) and picks the newest vehicle", async () => {
    userRows = [{ _id: "d1" }, { _id: "d2" }];
    // returned oldest -> newest, so the newest one must win for d1
    assignRows = [
      { _id: "a-old", driverId: "d1", assignedAt: new Date("2026-01-01") },
      { _id: "a-new", driverId: "d1", assignedAt: new Date("2026-06-01") },
    ];
    const { data } = (await ApplicationsServices.getAllDriverFromDB({})) as { data: any[] };
    expect(callsOf(assignCalls, "VehicleAssign.find")).toHaveLength(1);
    expect(callsOf(assignCalls, "VehicleAssign.find")[0].args[0]).toEqual({
      driverId: { $in: ["d1", "d2"] },
    });
    expect(callsOf(assignCalls, "sort")[0].args[0]).toEqual({ assignedAt: 1, _id: 1 });
    expect(data[0].vehicleAssign._id).toBe("a-new");
    expect(data[1].vehicleAssign).toBeNull();
  });
});

describe("PATCH /applications/:id", () => {
  const VALID_ID = "507f1f77bcf86cd799439011";
  const REVIEWER = { id: "507f1f77bcf86cd799439099", role: "DISPATCHER" };
  const DRIVER_DOC = {
    _id: VALID_ID,
    firstName: "Dana",
    lastName: "Lee",
    email: "dana@x.io",
  };
  const leanResult = (doc: any) => ({ lean: async () => doc });
  const decide = (body: any) =>
    ApplicationsServices.updateDriverApplicationsStatusToDB(VALID_ID, body, REVIEWER);
  const saved = () => findOneAndUpdate.mock.calls[0][1];

  beforeEach(() => findOneAndUpdate.mockReturnValue(leanResult(DRIVER_DOC)));

  it.each(["not-an-id", "", "{\"$ne\":null}"])("rejects bad id %j with 400", async (id) => {
    await expect(
      ApplicationsServices.updateDriverApplicationsStatusToDB(id, {
        applicationStatus: "approved",
      } as any),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it.each(["hacked", "pending", "", undefined, { $ne: "x" }, "APPROVED"])(
    "rejects applicationStatus %j with 400",
    async (applicationStatus) => {
      await expect(decide({ applicationStatus })).rejects.toMatchObject({
        statusCode: 400,
      });
      expect(findOneAndUpdate).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["rejected", {}],
    ["rejected", { reason: "   " }],
    ["rejected", { reason: 42 }],
    ["rejected", { note: "used the wrong field" }],
    ["info_requested", {}],
    ["info_requested", { note: "" }],
    ["info_requested", { reason: "used the wrong field" }],
  ])("%s without its text is a 400 (%j) and nothing is saved", async (status, extra) => {
    await expect(
      decide({ applicationStatus: status, ...extra }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    expect(sendNotifications).not.toHaveBeenCalled();
  });

  it("a note longer than 1000 characters is a 400", async () => {
    await expect(
      decide({ applicationStatus: "rejected", reason: "x".repeat(1001) }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await decide({ applicationStatus: "rejected", reason: "x".repeat(1000) });
    expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it("only touches DRIVER accounts (can't flag an admin or rider)", async () => {
    await decide({ applicationStatus: "approved" });
    expect(findOneAndUpdate.mock.calls[0][0]).toEqual({ _id: VALID_ID, role: "DRIVER" });
  });

  it("approve: verified, both notes cleared; extra body keys are dropped", async () => {
    await decide({
      applicationStatus: "approved",
      isAdminVerifiedDriver: false,
      role: "SUPER_ADMIN",
      accessScope: ["/staff"],
      $set: { role: "SUPER_ADMIN" },
      reason: "ignored on approve",
    });
    const update = saved();
    expect(Object.keys(update).sort()).toEqual(["$set", "$unset"]);
    expect(update.$set).toEqual({
      applicationStatus: "approved",
      isAdminVerifiedDriver: true,
      applicationReviewedAt: expect.any(Date),
    });
    expect(update.$unset).toEqual({ rejectionReason: "", infoRequestNote: "" });
  });

  it("reject: never verified, reason stored trimmed, old info note cleared", async () => {
    await decide({
      applicationStatus: "rejected",
      reason: "  License expired  ",
      isAdminVerifiedDriver: true,
    });
    expect(saved().$set).toEqual({
      applicationStatus: "rejected",
      isAdminVerifiedDriver: false,
      applicationReviewedAt: expect.any(Date),
      rejectionReason: "License expired",
    });
    expect(saved().$unset).toEqual({ infoRequestNote: "" });
  });

  it("request info: not verified, note stored, old rejection reason cleared", async () => {
    await decide({ applicationStatus: "info_requested", note: "Upload the back of your license" });
    expect(saved().$set).toEqual({
      applicationStatus: "info_requested",
      isAdminVerifiedDriver: false,
      applicationReviewedAt: expect.any(Date),
      infoRequestNote: "Upload the back of your license",
    });
    expect(saved().$unset).toEqual({ rejectionReason: "" });
  });

  it("runs validators and hides sensitive fields in the response", async () => {
    await decide({ applicationStatus: "approved" });
    const options = findOneAndUpdate.mock.calls[0][2];
    expect(options).toMatchObject({ returnDocument: "after", runValidators: true });
    for (const field of SENSITIVE) {
      expect(String(options.projection)).toContain(`-${field}`);
    }
  });

  it("404 when the id is not a driver, and nobody is notified", async () => {
    findOneAndUpdate.mockReturnValue(leanResult(null));
    await expect(decide({ applicationStatus: "approved" })).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(sendNotifications).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it.each([
    ["approved", {}, "driver_application.approved", "Application approved", null],
    ["rejected", { reason: "License expired" }, "driver_application.rejected", "Application not approved", "License expired"],
    ["info_requested", { note: "Upload insurance" }, "driver_application.info_requested", "More information needed", "Upload insurance"],
  ])("%s: the applicant gets an in-app notice and a push, linked to the application", async (status, extra, event, title, text) => {
    await decide({ applicationStatus: status, ...extra });
    expect(sendNotifications).toHaveBeenCalledTimes(1);
    const row = sendNotifications.mock.calls[0][0];
    expect(row).toMatchObject({
      text: title,
      receiver: VALID_ID,
      sender: REVIEWER.id,
      recipientRole: "DRIVER",
      referenceId: VALID_ID,
      screen: "driver_application",
      type: "user",
      event,
      entityType: "driver_application",
      entityId: VALID_ID,
    });
    if (text) expect(row.description).toContain(text);
    expect(sendPushNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userIds: VALID_ID,
        title,
        data: expect.objectContaining({
          screen: "driver_application",
          event,
          referenceId: VALID_ID,
          applicationStatus: status,
        }),
      }),
    );
  });

  it("emails: approval, rejection with the reason, info request with the note", async () => {
    await decide({ applicationStatus: "approved" });
    expect(sendEmail.mock.calls[0][0].subject).toMatch(/approved/i);

    await decide({ applicationStatus: "rejected", reason: "License expired" });
    expect(sendEmail.mock.calls[1][0].html).toContain("License expired");

    await decide({ applicationStatus: "info_requested", note: "Upload insurance" });
    expect(sendEmail.mock.calls[2][0].subject).toMatch(/more information/i);
    expect(sendEmail.mock.calls[2][0].html).toContain("Upload insurance");
    for (const [mail] of sendEmail.mock.calls) expect(mail.to).toBe("dana@x.io");
  });

  it("the reviewer's text is HTML-escaped in the email", async () => {
    await decide({
      applicationStatus: "rejected",
      reason: '<a href="https://evil">verify</a>',
    });
    const html = sendEmail.mock.calls[0][0].html;
    expect(html).not.toContain('<a href="https://evil">');
    expect(html).toContain("&lt;a href=");
  });

  it("reject and info request take the driver off duty; approve does not", async () => {
    await decide({ applicationStatus: "approved" });
    expect(endDutyIfOnDuty).not.toHaveBeenCalled();
    await decide({ applicationStatus: "rejected", reason: "No" });
    await decide({ applicationStatus: "info_requested", note: "More" });
    expect(endDutyIfOnDuty.mock.calls).toEqual([[VALID_ID], [VALID_ID]]);
  });

  it("a failing notice, push, email or duty end never undoes the saved decision", async () => {
    sendNotifications.mockRejectedValueOnce(new Error("db down"));
    sendPushNotification.mockRejectedValueOnce(new Error("redis down"));
    sendEmail.mockRejectedValueOnce(new Error("smtp down"));
    endDutyIfOnDuty.mockRejectedValueOnce(new Error("lock busy"));
    await expect(
      decide({ applicationStatus: "rejected", reason: "No" }),
    ).resolves.toMatchObject({ _id: VALID_ID });
  });

  it("without a reviewer the driver is the sender (system decision)", async () => {
    await ApplicationsServices.updateDriverApplicationsStatusToDB(VALID_ID, {
      applicationStatus: "approved",
    } as any);
    expect(sendNotifications.mock.calls[0][0].sender).toBe(VALID_ID);
  });
});

describe("QA-13: required documents before approval (policy on)", () => {
  const ID = "64b7f0c2a1b2c3d4e5f60009";
  it("approve is refused with what is missing; nothing saved, nobody told", async () => {
    activationBlockers.mockResolvedValueOnce([
      { key: "drivers_license", name: "Driver's License", problem: "waiting_review" },
      { key: "mvr", name: "Motor Vehicle Record (MVR)", problem: "missing" },
    ]);
    findOneAndUpdate.mockClear();
    sendNotifications.mockClear();
    await expect(
      ApplicationsServices.updateDriverApplicationsStatusToDB(ID, { applicationStatus: "approved" }),
    ).rejects.toThrow(
      "Approve the required documents first: Driver's License (not reviewed yet), Motor Vehicle Record (MVR) (not uploaded)",
    );
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    expect(sendNotifications).not.toHaveBeenCalled();
  });
  it("reject is never held back by documents", async () => {
    activationBlockers.mockClear();
    findOneAndUpdate.mockReturnValueOnce({ lean: async () => ({ _id: ID, email: "d@x.test", firstName: "D" }) });
    await ApplicationsServices.updateDriverApplicationsStatusToDB(ID, { applicationStatus: "rejected", reason: "No" });
    expect(activationBlockers).not.toHaveBeenCalled();
  });
});

it("GET /applications/drivers counts each driver's trips in one query", async () => {
  userRows = [{ _id: "d1", trip: 0 }, { _id: "d2", trip: 0 }];
  tripRows = [{ _id: "d1", count: 10 }];
  tripAggregate.mockClear();
  const { data } = await ApplicationsServices.getAllDriverFromDB({}, { role: "SUPER_ADMIN" } as any);
  expect(data.map((d: any) => d.trip)).toEqual([10, 0]);
  expect(tripAggregate).toHaveBeenCalledTimes(1);
  expect((tripAggregate.mock.calls[0] as any)[0][0].$match.driverId).toEqual({ $in: ["d1", "d2"] });
});
