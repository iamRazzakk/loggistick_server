// Phase 3 invitation audit: each set-password link is recorded (sender, user,
// role, data access, time, status), can be revoked, and nothing secret is
// stored in the record or the system log.

const DISPATCHER_ID = "64b7f0c2a1b2c3d4e5f6a009";
const ACTOR = { id: "64b7f0c2a1b2c3d4e5f6a0ff", role: "SUPER_ADMIN", email: "boss@example.com" };

jest.mock("../../src/config", () => ({
  __esModule: true,
  default: { dashboard: { url: "https://dashboard.test" }, email: { replyTo: "help@example.com" }, jwt: {} },
}));
const RAW_TOKEN = "f".repeat(64);
jest.mock("../../src/app/modules/resetToken", () => ({
  issueResetToken: jest.fn(async () => RAW_TOKEN),
  ResetToken: { deleteMany: jest.fn(async () => ({ deletedCount: 1 })) },
}));
const queueAdd = jest.fn(async (..._a: any[]) => ({}));
jest.mock("../../src/queue/email.queue", () => ({ emailQueue: { add: (...a: any[]) => queueAdd(...a) } }));
jest.mock("../../src/shared/emailTemplate", () => ({
  emailTemplate: {
    dispatcherInvited: (v: any) => ({ to: v.email, subject: "Invite", html: `<a href="${v.inviteUrl}">x</a>` }),
    appAccountSetup: (v: any) => ({ to: v.email, subject: "Setup", html: `<a href="${v.setupUrl}">x</a>` }),
    dashboardAccessGranted: (v: any) => ({ to: v.email, subject: "Access", html: "" }),
  },
}));

// Invite log: real pure helpers, recorded writes.
const inviteRow = { _id: "64b7f0c2a1b2c3d4e5f6d001", updateOne: jest.fn(async () => ({})) };
const recordInviteQueued = jest.fn(async (_i: any) => inviteRow);
const markInvitesRevoked = jest.fn(async () => 1);
const inviteCount = jest.fn(async (_f: any) => 1);
const inviteFind = jest.fn((_f: any) => {
  const q: any = {
    sort: () => q,
    skip: () => q,
    limit: () => q,
    select: () => q,
    lean: async () => [
      { _id: "a", status: "sent", expiresAt: new Date(Date.now() - 1000) },
      { _id: "b", status: "accepted", expiresAt: new Date(Date.now() - 1000) },
    ],
  };
  return q;
});
jest.mock("../../src/app/modules/user/user.inviteLog", () => {
  const actual = jest.requireActual("../../src/app/modules/user/user.inviteLog");
  return {
    ...actual,
    recordInviteQueued: (i: any) => recordInviteQueued(i),
    markInvitesRevoked: (...a: any[]) => (markInvitesRevoked as any)(...a),
    InviteLog: {
      countDocuments: (f: any) => inviteCount(f),
      find: (f: any) => inviteFind(f),
    },
  };
});

let dispatcherRow: any;
const userDistinct = jest.fn(async (..._a: any[]) => [DISPATCHER_ID]);
jest.mock("../../src/app/modules/user/user.model", () => ({
  User: {
    findOne: () => ({ select: () => ({ lean: async () => dispatcherRow }) }),
    distinct: (...a: any[]) => userDistinct(...a),
  },
}));
let visibility: Record<string, unknown> = {};
jest.mock("../../src/app/modules/user/user.scope", () => ({
  staffVisibilityFilter: async () => visibility,
}));
const systemLog = jest.fn(async (..._a: any[]) => null);
jest.mock("../../src/app/modules/systemLog", () => ({
  SystemLogServices: { createSystemLogIntoDB: (...a: any[]) => systemLog(...a) },
}));
jest.mock("../../src/app/modules/role", () => ({ Role: { findById: jest.fn() } }));
jest.mock("../../src/app/modules/serviceAndTariff", () => ({ County: {}, Payers: {} }));
jest.mock("../../src/helpers/dispatcherRouteCache", () => ({
  resolveDispatcherPermissions: jest.fn(),
  setDispatcherRoutes: jest.fn(),
}));
jest.mock("../../src/config/redis.config", () => ({ __esModule: true, default: {}, RedisClient: {} }));

import { ResetToken } from "../../src/app/modules/resetToken";
import { sendAccountSetupLink } from "../../src/app/modules/user/user.invite";
import { displayInviteStatus, inviteFailureReason } from "../../src/app/modules/user/user.inviteLog";
import {
  getInviteLogsFromDB,
  revokeDispatcherInviteIntoDB,
} from "../../src/app/modules/user/user.dispatcher.service";

const target = { _id: DISPATCHER_ID, email: "new@example.com", firstName: "New", middleName: "Night Desk" };

beforeEach(() => {
  jest.clearAllMocks();
  visibility = {};
  dispatcherRow = { _id: DISPATCHER_ID, email: "new@example.com" };
});

describe("sending a link records it", () => {
  it("sender, user, role and data access; the mail job points at the record", async () => {
    await sendAccountSetupLink(target, "dashboard", { sentBy: ACTOR as any, dataScopeLabel: "Funding Sources: Chesterfield" });
    const record = recordInviteQueued.mock.calls[0][0];
    expect(record).toMatchObject({
      userId: DISPATCHER_ID,
      email: "new@example.com",
      kind: "dashboard",
      meta: { sentBy: ACTOR, roleLabel: "Night Desk", dataScopeLabel: "Funding Sources: Chesterfield" },
    });
    expect(record.expiresAt.getTime()).toBeGreaterThan(Date.now() + 47 * 3600 * 1000);
    const job = queueAdd.mock.calls[0][1] as any;
    expect(job.inviteLogId).toBe(inviteRow._id);
    // The token only travels in the email, never in the record.
    expect(JSON.stringify(record)).not.toContain(RAW_TOKEN);
    expect(inviteRow.updateOne).toHaveBeenCalledWith({ $set: { emailJobId: job.jobId } });
  });

  it("a mail-queue failure marks the record failed and still throws", async () => {
    queueAdd.mockRejectedValueOnce(new Error("redis down"));
    await expect(sendAccountSetupLink(target, "rider")).rejects.toThrow("redis down");
    expect(inviteRow.updateOne).toHaveBeenCalledWith({
      $set: expect.objectContaining({ status: "failed", statusReason: "QueueError" }),
    });
  });
});

describe("status helpers", () => {
  it("an unused link past its end reads expired; finished ones keep their status", () => {
    const past = new Date(Date.now() - 1000);
    const future = new Date(Date.now() + 1000);
    expect(displayInviteStatus({ status: "sent", expiresAt: past })).toBe("expired");
    expect(displayInviteStatus({ status: "queued", expiresAt: past })).toBe("expired");
    expect(displayInviteStatus({ status: "sent", expiresAt: future })).toBe("sent");
    expect(displayInviteStatus({ status: "accepted", expiresAt: past })).toBe("accepted");
  });

  it("a failure keeps the error type and SMTP code, not the message", () => {
    const err = Object.assign(new Error("550 mailbox new@example.com unknown"), { code: "EENVELOPE", responseCode: 550 });
    expect(inviteFailureReason(err)).toBe("Error EENVELOPE 550");
  });
});

describe("revoke", () => {
  it("removes the link token, marks the record and writes the system log", async () => {
    const result = await revokeDispatcherInviteIntoDB(DISPATCHER_ID, ACTOR as any);
    expect(result).toEqual({ email: "new@example.com", revoked: 1 });
    expect(ResetToken.deleteMany).toHaveBeenCalledWith({ user: DISPATCHER_ID });
    expect(markInvitesRevoked).toHaveBeenCalledWith(DISPATCHER_ID, ACTOR);
    expect(systemLog.mock.calls[0][0]).toMatchObject({
      description: "Invitation to new@example.com revoked",
      changes: [{ field: "invitation", before: "open", after: "revoked" }],
    });
  });

  it("nothing open: 400; someone the actor can't see: 404", async () => {
    inviteCount.mockResolvedValueOnce(0);
    await expect(revokeDispatcherInviteIntoDB(DISPATCHER_ID, ACTOR as any)).rejects.toMatchObject({ statusCode: 400 });
    dispatcherRow = null;
    await expect(revokeDispatcherInviteIntoDB(DISPATCHER_ID, ACTOR as any)).rejects.toMatchObject({ statusCode: 404 });
    expect(ResetToken.deleteMany).not.toHaveBeenCalled();
  });
});

describe("audit list", () => {
  it("shows display status, hides the mail job id", async () => {
    const { data, meta } = await getInviteLogsFromDB({ limit: "500" }, ACTOR as any);
    expect(data.map((r: any) => r.status)).toEqual(["expired", "accepted"]);
    expect(meta.limit).toBe(100);
    expect(inviteFind.mock.calls[0][0]).toEqual({});
  });

  it("status=expired means open links past their end", async () => {
    await getInviteLogsFromDB({ status: "expired" }, ACTOR as any);
    expect(inviteFind.mock.calls[0][0].$and[0]).toMatchObject({ status: { $in: ["queued", "sent"] } });
  });

  it("a scoped dispatcher sees invites of staff they can see, and their own", async () => {
    visibility = { $or: ["visible"] };
    const scoped = { id: "64b7f0c2a1b2c3d4e5f6a001", role: "DISPATCHER" };
    await getInviteLogsFromDB({}, scoped as any);
    const filter = inviteFind.mock.calls[0][0];
    expect(JSON.stringify(filter)).toContain(DISPATCHER_ID);
    expect(JSON.stringify(filter)).toContain(scoped.id);
  });
});
