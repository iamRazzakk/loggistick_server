// Security #2, #3, #7: profile update whitelist, driver creation role,
// dispatcher scope escalation.
const findOneAndUpdate = jest.fn(async (_q: any, doc: any) => doc);
const create = jest.fn(async (doc: any) => {
  const user = { _id: "new1", ...doc };
  return { ...user, toObject: () => ({ ...user }) };
});
const isExistUserById = jest.fn();
// QA-18: account already using the email (null = new email).
let existingAccount: any = null;
const findOne = jest.fn((_q: any) => ({
  select: () => ({ lean: async () => existingAccount }),
}));
const findByIdAndUpdate = jest.fn((_id: any, upd: any) => ({
  select: async () => ({ _id: _id, ...existingAccount, ...upd, extraRoles: ["DISPATCHER"] }),
}));
// Phase 3 invite audit rows (covered in tests/security/inviteAudit.test.ts).
jest.mock("../../src/app/modules/user/user.inviteLog", () => ({
  ...jest.requireActual("../../src/app/modules/user/user.inviteLog"),
  recordInviteQueued: jest.fn(async () => ({ _id: "invite-log-1", updateOne: jest.fn(async () => ({})) })),
  markInvitesAccepted: jest.fn(async () => ({})),
  markInvitesRevoked: jest.fn(async () => 0),
}));
jest.mock("../../src/app/modules/user/user.model", () => ({
  User: {
    findOne: (q: any) => findOne(q),
    findByIdAndUpdate: (...a: any[]) => (findByIdAndUpdate as any)(...a),
    findOneAndUpdate: (...a: any[]) => (findOneAndUpdate as any)(...a),
    create: (...a: any[]) => (create as any)(...a),
    isExistUserById: (...a: any[]) => isExistUserById(...a),
    // QA-17 data scope lookup: these test staff were made before scopes (all data).
    findById: () => ({ select: () => ({ lean: async () => ({}) }) }),
  },
}));
const emailAdd = jest.fn();
jest.mock("../../src/queue/email.queue", () => ({
  emailQueue: { add: (...a: any[]) => emailAdd(...a) },
}));
jest.mock("../../src/redis/redis.service", () => ({ redisService: { post: jest.fn() } }));
const templateCalls: Record<string, any[]> = {};
jest.mock("../../src/shared/emailTemplate", () => ({
  emailTemplate: new Proxy(
    {},
    {
      get: (_t, name: string) => (values: any) => {
        (templateCalls[name] ??= []).push(values);
        return { to: values?.email ?? "x", subject: "s", html: "h" };
      },
    },
  ),
}));
const tokenCreate = jest.fn(async (doc: any) => doc);
const tokenDeleteMany = jest.fn(async () => ({}));
jest.mock("../../src/app/modules/resetToken/resetToken.model", () => ({
  ResetToken: {
    create: (...a: any[]) => (tokenCreate as any)(...a),
    deleteMany: (...a: any[]) => (tokenDeleteMany as any)(...a),
  },
}));
jest.mock("../../src/app/modules/systemLog", () => ({
  SystemLogServices: { createSystemLogIntoDB: jest.fn(async () => null) },
}));
const roleFindById = jest.fn();
jest.mock("../../src/app/modules/role", () => ({
  Role: { findById: (...a: any[]) => ({ lean: () => roleFindById(...a) }) },
}));
const allowed = new Set<string>(["/drivers", "/staff"]);
jest.mock("../../src/helpers/dispatcherRouteCache", () => ({
  getDispatcherAllowedSet: jest.fn(async () => allowed),
  resolveDispatcherPermissions: jest.fn(async () => [...allowed]),
  setDispatcherRoutes: jest.fn(),
}));

import { UserService } from "../../src/app/modules/user/user.service";
import { SystemLogServices } from "../../src/app/modules/systemLog";

beforeEach(() => {
  jest.clearAllMocks();
  existingAccount = null;
  for (const k of Object.keys(templateCalls)) delete templateCalls[k];
});

describe("#2 profile update", () => {
  it("ignores role / verified / email / password / ban flags", async () => {
    isExistUserById.mockResolvedValue({ role: "USER" });
    await UserService.updateProfileToDB({ id: "u1", role: "USER" } as any, {
      firstName: "New",
      role: "SUPER_ADMIN",
      verified: true,
      isBanned: false,
      isAdminVerifiedDriver: true,
      email: "evil@x.com",
      password: "x",
      accessScope: ["/staff"],
    } as any);
    expect(findOneAndUpdate.mock.calls[0][1]).toEqual({ firstName: "New" });
  });

  it("dispatcher can't change middleName (role label)", async () => {
    isExistUserById.mockResolvedValue({ role: "DISPATCHER" });
    await UserService.updateProfileToDB({ id: "d1" } as any, {
      middleName: "Super Admin",
      lastName: "L",
    } as any);
    expect(findOneAndUpdate.mock.calls[0][1]).toEqual({ lastName: "L" });
  });
});

describe("#3 admin driver creation", () => {
  it("always creates a DRIVER, never the role from the body", async () => {
    await UserService.createDriverAsAdminIntoDB({
      firstName: "D",
      password: "longenough",
      role: "SUPER_ADMIN",
      accessScope: ["/staff"],
      driverData: { licenseNumber: "L", evil: 1 },
    } as any);
    const doc = create.mock.calls[0][0];
    expect(doc.role).toBe("DRIVER");
    expect(doc).not.toHaveProperty("accessScope");
    expect(doc.driverData).toEqual({ licenseNumber: "L" });
  });

  it("QA-19: ignores a password from staff and emails the driver a set-password link", async () => {
    const result: any = await UserService.createDriverAsAdminIntoDB({
      firstName: "D",
      lastName: "R",
      email: "driver@logiss.test",
      password: "123456",
    } as any);
    expect(create.mock.calls[0][0].password).not.toBe("123456");
    expect(create.mock.calls[0][0].password.length).toBeGreaterThanOrEqual(32);
    const mail = templateCalls.appAccountSetup[0];
    expect(mail.email).toBe("driver@logiss.test");
    expect(mail.accountLabel).toBe("driver");
    expect(mail.setupUrl).toMatch(/\/reset-password#invite=[a-f0-9]{64}&app=1$/);
    expect(JSON.stringify(mail)).not.toContain("123456");
    expect(templateCalls.driverCreated).toBeUndefined();
    expect(result).not.toHaveProperty("password");
  });
});

describe("#7 dispatcher scope escalation", () => {
  const dispatcher = { id: "d1", role: "DISPATCHER" };

  it("dispatcher can't grant routes they don't have", async () => {
    await expect(
      UserService.createDispatcherAsAdminIntoDB(
        { accessScope: ["/drivers", "/finance"] } as any,
        dispatcher as any,
      ),
    ).rejects.toThrow("/finance");
    expect(create).not.toHaveBeenCalled();
  });

  it("dispatcher can't change their own scope", async () => {
    await expect(
      UserService.updateDispatcherRoutesIntoDB("d1", ["/drivers"], dispatcher as any),
    ).rejects.toThrow("own access");
  });

  it("dispatcher can grant a subset of their routes", async () => {
    await UserService.createDispatcherAsAdminIntoDB(
      { accessScope: ["/drivers"], email: "a@b.com" } as any,
      dispatcher as any,
    );
    expect(create.mock.calls[0][0].accessScope).toEqual(["/drivers"]);
  });
});

describe("QA-19 dashboard invitation", () => {
  const admin = { id: "a1", role: "SUPER_ADMIN" };

  it("logs a resent invitation without the link or token", async () => {
    existingAccount = { _id: "d9", email: "new@logiss.test", firstName: "Hasib" };
    await UserService.resendDispatcherInviteIntoDB("d9", admin as any);
    const log = (SystemLogServices.createSystemLogIntoDB as jest.Mock).mock.calls[0][0];
    expect(log).toMatchObject({ actor: admin, action: "UPDATE", module: "users", entityId: "d9" });
    // An UPDATE without changes is not saved.
    expect(log.changes).toHaveLength(1);
    expect(JSON.stringify(log)).not.toMatch(/[a-f0-9]{64}/);
  });

  it("ignores a password in the request and emails a single-use link instead", async () => {
    const result: any = await UserService.createDispatcherAsAdminIntoDB(
      {
        accessScope: ["/drivers"],
        email: "new@logiss.test",
        firstName: "Hasib",
        password: "chosen-by-admin",
      } as any,
      admin as any,
    );

    const doc = create.mock.calls[0][0];
    expect(doc.password).not.toBe("chosen-by-admin");
    expect(doc.password.length).toBeGreaterThanOrEqual(32);
    expect(doc.role).toBe("DISPATCHER");

    // One token, stored as a SHA-256 hash, expiring in about 48 hours.
    expect(tokenDeleteMany).toHaveBeenCalledWith({ user: "new1" });
    const token = tokenCreate.mock.calls[0][0];
    expect(token.user).toBe("new1");
    expect(token.token).toMatch(/^[a-f0-9]{64}$/);
    const hours = (token.expireAt.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(47);
    expect(hours).toBeLessThanOrEqual(48);

    const invite = templateCalls.dispatcherInvited[0];
    expect(invite.email).toBe("new@logiss.test");
    expect(invite.inviteUrl).toMatch(/\/reset-password#invite=[a-f0-9]{64}$/);
    // The raw token in the link is not what is stored.
    expect(invite.inviteUrl).not.toContain(token.token);
    expect(invite.loginUrl).toMatch(/\/login$/);
    expect(JSON.stringify(invite)).not.toContain("chosen-by-admin");
    expect(emailAdd).toHaveBeenCalledTimes(1);

    // The API response never carries the password (hash).
    expect(result).not.toHaveProperty("password");
    expect(result.email).toBe("new@logiss.test");
  });
});

describe("QA-18 one email, more than one role", () => {
  const admin = { id: "a1", role: "SUPER_ADMIN" };
  const driver = { _id: "drv1", email: "sam@logiss.test", role: "DRIVER", extraRoles: [] };

  it("a driver's email is not a new account: 409 EMAIL_HAS_APP_ACCOUNT", async () => {
    existingAccount = driver;
    await expect(
      UserService.createDispatcherAsAdminIntoDB(
        { accessScope: ["/drivers"], email: "Sam@Logiss.test" } as any,
        admin as any,
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: "EMAIL_HAS_APP_ACCOUNT" });
    expect(findOne.mock.calls[0][0]).toEqual({ email: "sam@logiss.test" });
    expect(create).not.toHaveBeenCalled();
    expect(findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it("assignExisting adds DISPATCHER to the same account; no new password or link", async () => {
    existingAccount = driver;
    const result: any = await UserService.createDispatcherAsAdminIntoDB(
      { accessScope: ["/drivers"], email: "sam@logiss.test", assignExisting: true } as any,
      admin as any,
    );
    expect(create).not.toHaveBeenCalled();
    const [id, update] = findByIdAndUpdate.mock.calls[0];
    expect(id).toBe("drv1");
    expect(update).toEqual({
      $addToSet: { extraRoles: "DISPATCHER" },
      roleId: null,
      accessScope: ["/drivers"],
      // QA-17: an unscoped inviter gives "all data" by default.
      dataScope: { all: true, payerIds: [], countyIds: [], includePrivatePay: false },
    });
    // Main role, password and driver data are not in the update.
    expect(update).not.toHaveProperty("role");
    expect(update).not.toHaveProperty("password");
    expect(tokenCreate).not.toHaveBeenCalled();
    expect(templateCalls.dashboardAccessGranted[0].email).toBe("sam@logiss.test");
    expect(result.extraRoles).toEqual(["DISPATCHER"]);
  });

  it("assignExisting must be literally true", async () => {
    existingAccount = driver;
    await expect(
      UserService.createDispatcherAsAdminIntoDB(
        { accessScope: ["/drivers"], email: "sam@logiss.test", assignExisting: "true" } as any,
        admin as any,
      ),
    ).rejects.toMatchObject({ code: "EMAIL_HAS_APP_ACCOUNT" });
  });

  it("an email that already has dashboard access is refused", async () => {
    existingAccount = { ...driver, extraRoles: ["DISPATCHER"] };
    await expect(
      UserService.createDispatcherAsAdminIntoDB(
        { accessScope: ["/drivers"], email: "sam@logiss.test", assignExisting: true } as any,
        admin as any,
      ),
    ).rejects.toThrow("already has dashboard access");
  });

  it("a suspended account doesn't get dashboard access", async () => {
    existingAccount = { ...driver, isBanned: true };
    await expect(
      UserService.createDispatcherAsAdminIntoDB(
        { accessScope: ["/drivers"], email: "sam@logiss.test", assignExisting: true } as any,
        admin as any,
      ),
    ).rejects.toThrow("suspended");
  });

  it("a dispatcher can't add pages they don't have, even to an existing account", async () => {
    existingAccount = driver;
    await expect(
      UserService.createDispatcherAsAdminIntoDB(
        { accessScope: ["/finance"], email: "sam@logiss.test", assignExisting: true } as any,
        { id: "d1", role: "DISPATCHER" } as any,
      ),
    ).rejects.toThrow("/finance");
    expect(findByIdAndUpdate).not.toHaveBeenCalled();
  });
});
