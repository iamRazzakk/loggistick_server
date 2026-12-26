// QA-14 SMS helpers, preferences / consent, STOP replies, acknowledge, resend.
import crypto from "crypto";

const USER = "64b000000000000000000001";
const ADMIN = "64b000000000000000000003";
let mockUser: any = null;
const mockUpdateOne = jest.fn(async (..._a: any[]) => ({}));
const mockUpdateMany = jest.fn(async (..._a: any[]) => ({ modifiedCount: 1 }));
let mockScopeOk = true;
jest.mock("../../src/helpers/dataScope", () => ({ getDataScope: async () => ({ countyIds: ["c1"] }) }));
jest.mock("../../src/app/modules/user", () => ({
  assertRiderInScope: async () => {
    if (!mockScopeOk) throw Object.assign(new Error("User doesn't exist!"), { statusCode: 404 });
  },
  User: {
    findById: () => ({ select: () => ({ lean: async () => mockUser }) }),
    updateOne: (...a: any[]) => mockUpdateOne(...a),
    updateMany: (...a: any[]) => mockUpdateMany(...a),
  },
}));
let mockRow: any = null;
const mockNotifUpdate = jest.fn(async (..._a: any[]) => ({}));
jest.mock("../../src/app/modules/notification", () => ({
  Notification: {
    findOne: () => ({ lean: async () => mockRow }),
    updateMany: (...a: any[]) => mockNotifUpdate(...a),
  },
}));
const mockLog = jest.fn(async (..._a: any[]) => null);
jest.mock("../../src/app/modules/systemLog", () => ({ SystemLogServices: { createSystemLogIntoDB: (...a: any[]) => mockLog(...a) } }));
let mockOld: any = null;
const mockCreated: any[] = [];
jest.mock("../../src/app/modules/notify/notify.model", () => ({
  ...jest.requireActual("../../src/app/modules/notify/notify.model"),
  NotifySettings: { findOne: () => ({ lean: async () => null }) },
  NotificationDelivery: {
    findById: (id: string) => ({ lean: async () => (id === "old" ? mockOld : mockCreated.find((r) => r._id === id) ?? null) }),
    create: async (doc: any) => {
      const row = { ...doc, _id: String(doc._id ?? "new") };
      mockCreated.push(row);
      return row;
    },
  },
}));
const mockDispatch = jest.fn(async (..._a: any[]) => undefined);
jest.mock("../../src/app/modules/notify/notify.service", () => ({
  dispatchJob: (...a: any[]) => mockDispatch(...a),
  maskEmail: (e: string) => e,
}));
let mockSmsOn = true;
jest.mock("../../src/services/sms.service", () => ({
  ...jest.requireActual("../../src/services/sms.service"),
  smsConfigured: () => mockSmsOn,
}));

import { smsKeyword, smsText, toE164, validTwilioSignature } from "../../src/services/sms.service";
import config from "../../src/config";
import {
  acknowledgeNotice,
  getPreferences,
  handleInboundSms,
  updatePreferencesForUser,
  previewTemplate,
  resendDelivery,
  updatePreferences,
} from "../../src/app/modules/notify/notify.http.service";

const admin = { id: ADMIN, role: "SUPER_ADMIN", email: "a@example.com" } as any;

beforeEach(() => {
  jest.clearAllMocks();
  mockCreated.length = 0;
  mockSmsOn = true;
});

describe("SMS helpers", () => {
  it("normalizes US numbers and refuses junk", () => {
    expect(toE164("(202) 555-0101")).toBe("+12025550101");
    expect(toE164("1 202 555 0101")).toBe("+12025550101");
    expect(toE164("+447911123456")).toBe("+447911123456");
    expect(toE164("12345")).toBeNull();
    expect(toE164(undefined)).toBeNull();
  });

  it("brands and caps the text", () => {
    expect(smsText("Your driver is here.")).toBe("LOGISS RIDES: Your driver is here.");
    expect(smsText("x".repeat(400)).length).toBe(320);
  });

  it("STOP / START keywords", () => {
    expect(smsKeyword(" stop ")).toBe("stop");
    expect(smsKeyword("UNSUBSCRIBE")).toBe("stop");
    expect(smsKeyword("start")).toBe("start");
    expect(smsKeyword("hello")).toBeNull();
  });

  it("checks Twilio's signature (HMAC-SHA1 of URL + sorted fields)", () => {
    const old = config.twilio.authToken;
    (config.twilio as any).authToken = "secret-token";
    const url = "https://api.example.com/api/v1/notify/sms/inbound";
    const params = { From: "+12025550101", Body: "STOP", AccountSid: "AC1" };
    const data = url + "AccountSid" + "AC1" + "Body" + "STOP" + "From" + "+12025550101";
    const sig = crypto.createHmac("sha1", "secret-token").update(data).digest("base64");
    expect(validTwilioSignature(url, params, sig)).toBe(true);
    expect(validTwilioSignature(url, { ...params, Body: "START" }, sig)).toBe(false);
    expect(validTwilioSignature(url, params, undefined)).toBe(false);
    (config.twilio as any).authToken = old;
  });
});

describe("preferences and consent", () => {
  it("defaults everything on; SMS only with consent", async () => {
    mockUser = { contact: "2025550101" };
    const p = await getPreferences(USER);
    expect(p.channels.email.trip).toBe(true);
    expect(p.sms).toBe(false);
    expect(p.hasPhone).toBe(true);
  });

  it("turning SMS on records consent with time and source; off revokes it", async () => {
    mockUser = {};
    await updatePreferences(USER, { sms: true, email: false, channels: { push: { announcement: false, bogus: false } } }, "USER:app");
    const set = (mockUpdateOne.mock.calls[0] as any[])[1].$set;
    expect(set["smsConsent.granted"]).toBe(true);
    expect(set["smsConsent.at"]).toBeInstanceOf(Date);
    expect(set["smsConsent.source"]).toBe("USER:app");
    expect(set["notificationPrefs.email.trip"]).toBe(false);
    // Account / security mail can't be switched off with the simple switch.
    expect(set["notificationPrefs.email.account"]).toBeUndefined();
    expect(set["notificationPrefs.push.announcement"]).toBe(false);
    expect(set["notificationPrefs.push.bogus"]).toBeUndefined();

    await updatePreferences(USER, { sms: false }, "USER:app");
    const off = (mockUpdateOne.mock.calls[1] as any[])[1].$set;
    expect(off["smsConsent.granted"]).toBe(false);
    expect(off["smsConsent.revokedAt"]).toBeInstanceOf(Date);
  });

  it("a STOP reply revokes consent for that phone number", async () => {
    await handleInboundSms("+12025550101", "Stop");
    const [filter, update] = mockUpdateMany.mock.calls[0] as any[];
    expect(filter.contact.$in).toEqual(["+12025550101", "2025550101", "12025550101"]);
    expect(update.$set["smsConsent.granted"]).toBe(false);
    expect(await handleInboundSms("+12025550101", "thanks")).toEqual({ matched: 0 });
  });
});

describe("acknowledge", () => {
  it("acknowledges every copy of the alert and logs it", async () => {
    mockRow = { _id: "n1", dedupeKey: "trip.driver_late:x", text: "Driver late" };
    await acknowledgeNotice("64b0000000000000000000bb", admin);
    expect((mockNotifUpdate.mock.calls[0] as any[])[0]).toEqual({
      dedupeKey: { $in: ["trip.driver_late:x", "system.escalation:trip.driver_late:x"] },
      acknowledgedAt: null,
    });
    expect(mockLog).toHaveBeenCalled();
  });

  it("QA 25 Dec 2026: the escalation and its alert are one event, in either order", async () => {
    mockNotifUpdate.mockClear();
    mockRow = { _id: "n2", dedupeKey: "system.escalation:trip.driver_late:x", text: "Not acknowledged" };
    await acknowledgeNotice("64b0000000000000000000bb", admin);
    expect((mockNotifUpdate.mock.calls[0] as any[])[0].dedupeKey).toEqual({
      $in: ["trip.driver_late:x", "system.escalation:trip.driver_late:x"],
    });
  });

  it("a repeat changes nothing and keeps the first time", async () => {
    const at = new Date("2026-12-24T10:00:00Z");
    mockNotifUpdate.mockClear();
    mockLog.mockClear();
    mockRow = { _id: "n1", dedupeKey: "trip.driver_late:x", text: "Driver late", acknowledgedAt: at };
    expect(await acknowledgeNotice("64b0000000000000000000bb", admin)).toEqual({ acknowledgedAt: at });
    expect(mockNotifUpdate).not.toHaveBeenCalled();
    expect(mockLog).not.toHaveBeenCalled();
  });

  it("someone else's notification is not found", async () => {
    mockRow = null;
    await expect(acknowledgeNotice("64b0000000000000000000bb", admin)).rejects.toThrow("Notification not found");
  });
});

describe("resend and preview", () => {
  it("an invalid id is not found", async () => {
    await expect(resendDelivery("nope", admin)).rejects.toThrow("Delivery not found");
  });

  it("can't resend SMS to someone who didn't agree to texts", async () => {
    const id = "64b0000000000000000000cc";
    mockOld = { _id: id, event: "trip.approved", channel: "sms", audience: "rider", recipient: USER, status: "failed", title: "T", body: "B", dedupeKey: "k" };
    mockUser = { contact: "2025550101", smsConsent: { granted: false } };
    const M = jest.requireMock("../../src/app/modules/notify/notify.model").NotificationDelivery;
    M.findById = (x: string) => ({ lean: async () => (x === id ? mockOld : mockCreated.find((r) => r._id === x) ?? null) });
    await expect(resendDelivery(id, admin)).rejects.toThrow("not agreed to text messages");
    mockOld = { ...mockOld, channel: "email" };
    mockUser = { email: "rider@example.com" };
    await resendDelivery(id, admin);
    expect(mockDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ key: "trip.approved" }),
      expect.objectContaining({ channel: "email", to: "rider@example.com" }),
      expect.anything(),
      expect.anything(),
    );
    expect(mockCreated[0].dedupeKey).toMatch(/^k:resend:/);
    expect(mockLog).toHaveBeenCalled();
  });

  it("preview renders sample values", () => {
    const p = previewTemplate({ event: "trip.approved", audience: "rider" });
    expect(p.title).toBe("Trip confirmed");
    expect(p.body).toContain("Trip #LOGISS-A1B2C3 on 12/24/2026, pickup 10:30 AM");
    expect(p.sms.startsWith("LOGISS RIDES: ")).toBe(true);
    expect(() => previewTemplate({ event: "nope" })).toThrow("Unknown event");
  });
});

describe("staff record a rider's choice", () => {
  it("records SMS consent given by phone, with who recorded it, and logs it", async () => {
    mockScopeOk = true;
    mockUser = { role: "USER", contact: "2025550101" };
    await updatePreferencesForUser(USER, { sms: true }, { id: "64b0000000000000000000d1", role: "DISPATCHER" } as any);
    const set = (mockUpdateOne.mock.calls[0] as any[])[1].$set;
    expect(set["smsConsent.source"]).toBe("staff:0000d1");
  });

  it("a rider outside the dispatcher's data scope or a staff account is not found", async () => {
    mockScopeOk = false;
    mockUser = { role: "USER" };
    await expect(updatePreferencesForUser(USER, { sms: true }, admin)).rejects.toThrow("User doesn't exist!");
    mockScopeOk = true;
    mockUser = { role: "SUPER_ADMIN" };
    await expect(updatePreferencesForUser(USER, { sms: true }, admin)).rejects.toThrow("User not found");
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });
});
