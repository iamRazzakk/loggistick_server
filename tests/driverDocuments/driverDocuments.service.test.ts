// QA-13: review, secure file access, policy-driven gates.
import { Types } from "mongoose";

const DRIVER = "64b7f0c2a1b2c3d4e5f60001";
const OTHER_DRIVER = "64b7f0c2a1b2c3d4e5f60002";
const ADMIN = "64b7f0c2a1b2c3d4e5f6a001";
const DOC = "64b7f0c2a1b2c3d4e5f6d001";

let policy: any;
let docs: any[];
const lean = (v: any) => ({ lean: async () => v, select: () => ({ lean: async () => v }), sort: () => ({ lean: async () => v }) });

const findOneAndUpdateDoc = jest.fn();
const sendNotifications = jest.fn(async (..._a: any[]) => ({}));
const sendPushNotification = jest.fn(async (..._a: any[]) => ({}));
const notifyStaff = jest.fn(async (..._a: any[]) => 1);
const sendEmail = jest.fn(async (..._a: any[]) => undefined);

jest.mock("../../src/app/modules/driverDocuments/driverDocuments.model", () => ({
  DocumentPolicy: { findOneAndUpdate: () => lean(policy) },
  DocumentCategory: {
    bulkWrite: async () => ({}),
    find: () => {
      const { DEFAULT_CATEGORIES } = jest.requireActual("../../src/app/modules/driverDocuments/driverDocuments.constants");
      return lean(DEFAULT_CATEGORIES.map((c: any) => ({ ...c, archived: false })));
    },
  },
  DriverDocument: {
    find: (f: any) => lean(docs.filter((d) => String(d.driver) === String(f.driver) && (f.superseded === undefined || !!d.superseded === f.superseded))),
    findById: (id: any) => lean(docs.find((d) => String(d._id) === String(id)) ?? null),
    findOneAndUpdate: (...a: any[]) => lean(findOneAndUpdateDoc(...a)),
    updateOne: async () => ({ modifiedCount: 1 }),
  },
}));
jest.mock("../../src/app/modules/user", () => ({
  User: {
    findById: () => lean({ email: "driver@example.test", firstName: "Dana", lastName: "Driver" }),
    exists: async () => ({ _id: 1 }),
  },
}));
jest.mock("../../src/helpers/notificationsHelper", () => ({
  sendNotifications: (...a: any[]) => sendNotifications(...a),
  sendPushNotification: (...a: any[]) => sendPushNotification(...a),
  notifyStaff: (...a: any[]) => notifyStaff(...a),
}));
jest.mock("../../src/helpers/emailHelper", () => ({ emailHelper: { sendEmail: (...a: any[]) => sendEmail(...a) } }));

import {
  DriverDocumentServices,
  activationBlockers,
  applicationSubmitBlockers,
  expiredDocumentDutyBlock,
} from "../../src/app/modules/driverDocuments/driverDocuments.service";

beforeEach(() => {
  policy = { reminderDays: [30, 14, 7], requireForActivation: false, expiredAction: "notify_only" };
  docs = [];
  findOneAndUpdateDoc.mockReset();
});

describe("per-document review", () => {
  it("reject needs a reason; nothing is saved without one", async () => {
    await expect(
      DriverDocumentServices.reviewDocument(DOC, { decision: "rejected", reason: "  " }, { id: ADMIN, role: "SUPER_ADMIN" }),
    ).rejects.toThrow("Give the driver a reason");
    expect(findOneAndUpdateDoc).not.toHaveBeenCalled();
  });

  it("reject saves who/when/why and tells the driver (in-app, push, email)", async () => {
    findOneAndUpdateDoc.mockReturnValue({
      _id: new Types.ObjectId(DOC),
      driver: new Types.ObjectId(DRIVER),
      categoryName: "Drug Test Results",
      status: "rejected",
      history: [{}, {}],
      files: [],
    });
    const out = await DriverDocumentServices.reviewDocument(DOC, { decision: "rejected", reason: "Unreadable" }, { id: ADMIN, role: "SUPER_ADMIN" });
    const [filter, update] = findOneAndUpdateDoc.mock.calls[0];
    expect(filter).toMatchObject({ superseded: false });
    expect(update.$set).toMatchObject({ status: "rejected", reviewNote: "Unreadable" });
    expect(String(update.$set.reviewedBy)).toBe(ADMIN);
    expect(update.$push.history).toMatchObject({ action: "rejected", role: "SUPER_ADMIN", note: "Unreadable" });
    expect(sendNotifications.mock.calls[0][0]).toMatchObject({ event: "driver_document.reviewed", receiver: expect.anything() });
    expect(sendPushNotification).toHaveBeenCalled();
    expect(sendEmail.mock.calls[0][0].subject).toBe("Your Drug Test Results was not accepted");
    expect(out.status).toBe("rejected");
    // File paths on disk never leave the server.
    expect(JSON.stringify(out)).not.toMatch(/storedName/);
  });

  it("refuses an unknown decision", async () => {
    await expect(DriverDocumentServices.reviewDocument(DOC, { decision: "maybe" }, undefined)).rejects.toThrow(/decision must be/);
  });
});

describe("file access", () => {
  beforeEach(() => {
    docs = [{ _id: new Types.ObjectId(DOC), driver: new Types.ObjectId(DRIVER), files: [{ side: "front", storedName: "x.png", mimeType: "image/png", originalName: "front.png" }] }];
  });
  it("another driver gets not found (no hint the document exists)", async () => {
    await expect(DriverDocumentServices.openFile(DOC, "front", { id: OTHER_DRIVER, role: "DRIVER" })).rejects.toThrow("Document not found");
  });
  it("a stored name cannot point outside the secure folder", async () => {
    docs[0].files[0].storedName = "../../.env";
    await expect(DriverDocumentServices.openFile(DOC, "front", { id: ADMIN, role: "SUPER_ADMIN" })).rejects.toThrow("File not found");
  });
});

describe("gates follow the policy", () => {
  it("off: nothing blocks approval or submission (old app still works)", async () => {
    expect(await activationBlockers(DRIVER)).toEqual([]);
    expect(await applicationSubmitBlockers(DRIVER)).toEqual([]);
  });
  it("on: the license must be uploaded and approved", async () => {
    policy.requireForActivation = true;
    expect(await applicationSubmitBlockers(DRIVER)).toEqual([{ key: "drivers_license", name: "Driver's License", problem: "missing" }]);
    docs = [{ driver: DRIVER, categoryKey: "drivers_license", status: "pending" }];
    expect(await applicationSubmitBlockers(DRIVER)).toEqual([]);
    expect((await activationBlockers(DRIVER))[0].problem).toBe("waiting_review");
    docs[0].status = "approved";
    docs[0].expirationDate = new Date(Date.now() + 400 * 86400000);
    expect(await activationBlockers(DRIVER)).toEqual([]);
  });
  it("an expired required document blocks duty only with block_duty", async () => {
    docs = [{ driver: DRIVER, categoryKey: "drivers_license", categoryName: "Driver's License", status: "approved", expirationDate: new Date(Date.now() - 3 * 86400000) }];
    expect(await expiredDocumentDutyBlock(DRIVER)).toBeNull();
    policy.expiredAction = "block_duty";
    expect(await expiredDocumentDutyBlock(DRIVER)).toBe("Your Driver's License has expired. Upload a new one before going on duty.");
  });
});
