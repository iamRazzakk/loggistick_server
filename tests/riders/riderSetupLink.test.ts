// QA-19: a rider created by staff gets a set-password link, never a password.
const create = jest.fn(async (doc: any) => {
  const user = { _id: "r1", ...doc };
  return { ...user, toObject: () => ({ ...user }) };
});
// Phase 3 invite audit rows (covered in tests/security/inviteAudit.test.ts).
jest.mock("../../src/app/modules/user/user.inviteLog", () => ({
  ...jest.requireActual("../../src/app/modules/user/user.inviteLog"),
  recordInviteQueued: jest.fn(async () => ({ _id: "invite-log-1", updateOne: jest.fn(async () => ({})) })),
  markInvitesAccepted: jest.fn(async () => ({})),
  markInvitesRevoked: jest.fn(async () => 0),
}));
jest.mock("../../src/app/modules/user/user.model", () => ({
  User: {
    findOne: jest.fn(async () => null),
    create: (...a: any[]) => (create as any)(...a),
    deleteOne: jest.fn(),
  },
}));
jest.mock("../../src/app/modules/riderEligibility", () => ({
  verifyForSignup: jest.fn(async () => null),
  claimForUser: jest.fn(async () => true),
}));
const emailAdd = jest.fn();
jest.mock("../../src/queue/email.queue", () => ({
  emailQueue: { add: (...a: any[]) => emailAdd(...a) },
}));
const tokenCreate = jest.fn(async (doc: any) => doc);
jest.mock("../../src/app/modules/resetToken/resetToken.model", () => ({
  ResetToken: {
    create: (...a: any[]) => (tokenCreate as any)(...a),
    deleteMany: jest.fn(async () => ({})),
  },
}));

import { UserManagementServices } from "../../src/app/modules/user-management/user-management.service";

beforeEach(() => jest.clearAllMocks());

describe("staff-created rider", () => {
  it("gets a random password and an emailed set-password link for the app", async () => {
    const result: any = await UserManagementServices.createUserManagement({
      firstName: "Jane",
      lastName: "Doe",
      email: "Jane@Example.com",
      contact: "+18045551234",
      dateOfBirth: "1960-05-06",
    });

    const doc = create.mock.calls[0][0];
    expect(doc.role).toBe("USER");
    expect(doc.password.length).toBeGreaterThanOrEqual(32);
    expect(doc.password).not.toMatch(/^logg\d{6}$/);

    expect(tokenCreate.mock.calls[0][0].token).toMatch(/^[a-f0-9]{64}$/);
    const job = emailAdd.mock.calls[0][1];
    expect(job.to).toBe("jane@example.com");
    expect(job.html).toMatch(/reset-password#invite=[a-f0-9]{64}&amp;app=1|reset-password#invite=[a-f0-9]{64}&app=1/);
    expect(job.html).not.toContain(doc.password);
    expect(job.html).not.toMatch(/Password:<\/strong>/);

    expect(result).not.toHaveProperty("password");
    expect(result.credentialsEmailSent).toBe(true);
  });

  it("still creates the rider when the email can't be queued", async () => {
    emailAdd.mockRejectedValueOnce(new Error("redis down"));
    const result: any = await UserManagementServices.createUserManagement({
      firstName: "Jane",
      lastName: "Doe",
      email: "jane2@example.com",
      contact: "+18045551234",
      dateOfBirth: "1960-05-06",
    });
    expect(result.credentialsEmailSent).toBe(false);
  });

  // QA-01 Rev4: no made-up date of birth (it never matched the approved list).
  it("needs a date of birth when staff and the approved record give none", async () => {
    await expect(
      UserManagementServices.createUserManagement({
        firstName: "Jane",
        lastName: "Doe",
        email: "jane3@example.com",
        contact: "+18045551234",
      }),
    ).rejects.toThrow("Date of birth is required.");
    expect(create).not.toHaveBeenCalled();
  });
});
