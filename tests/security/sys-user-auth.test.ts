// System review, group 3 (auth module): login enumeration, OTP brute force,
// reset-token reuse / storage, password policy, social account linking,
// user-details leak, account deletion. Attack cases written first; the
// services were then fixed until they pass.
process.env.JWT_SECRET = "test-secret";
process.env.JWT_REFRESH_SECRET = "test-refresh";
process.env.JWT_ISSUER = "iss";
process.env.JWT_AUDIENCE = "aud";
process.env.JWT_ACCESS_EXPIRES_IN = "15m";
process.env.JWT_REFRESH_EXPIRES_IN = "7d";

// ---------- in-memory fakes ----------
const redis = new Map<string, string>();
// Phase 3 invite audit rows (covered in tests/security/inviteAudit.test.ts).
jest.mock("../../src/app/modules/user/user.inviteLog", () => ({
  ...jest.requireActual("../../src/app/modules/user/user.inviteLog"),
  recordInviteQueued: jest.fn(async () => ({ _id: "invite-log-1", updateOne: jest.fn(async () => ({})) })),
  markInvitesAccepted: jest.fn(async () => ({})),
  markInvitesRevoked: jest.fn(async () => 0),
}));
jest.mock("../../src/redis/redis.service", () => ({
  redisService: {
    post: async ({ key, value }: any) => void redis.set(key, String(value)),
    get: async (key: string) => redis.get(key) ?? null,
    del: async (key: string) => void redis.delete(key),
    expire: async () => undefined,
    // Same contract as Redis INCR: atomic read-modify-write in one step.
    incr: async (key: string) => {
      const next = Number(redis.get(key) ?? 0) + 1;
      redis.set(key, String(next));
      return next;
    },
  },
}));
jest.mock("../../src/helpers/emailHelper", () => ({ emailHelper: { sendEmail: jest.fn() } }));
const notifyStaff = jest.fn(async (_n: any) => 1);
jest.mock("../../src/helpers/notificationsHelper", () => ({ notifyStaff: (n: any) => notifyStaff(n) }));
jest.mock("../../src/shared/emailTemplate", () => ({
  emailTemplate: new Proxy({}, { get: () => () => ({ to: "x", subject: "s", html: "h" }) }),
}));
jest.mock("../../src/helpers/dispatcherRouteCache", () => ({
  getDispatcherAllowedSet: jest.fn(async () => new Set()),
  setDispatcherRoutes: jest.fn(),
}));
const verifyIdToken = jest.fn();
jest.mock("../../src/firebase", () => ({ getFirebaseAuth: () => ({ verifyIdToken }) }));
jest.mock("../../src/app/modules/booking", () => ({ Booking: { aggregate: async () => [] } }));
jest.mock("../../src/app/modules/riderEligibility", () => ({
  ...jest.requireActual("../../src/app/modules/riderEligibility"),
  eligibilityForUser: async () => [],
}));

/** Minimal Mongo-like store for reset tokens (supports old and new access patterns). */
let tokens: any[] = [];
const matches = (doc: any, filter: any) =>
  Object.entries(filter).every(([k, v]: [string, any]) => {
    if (v && typeof v === "object" && "$gt" in v) return doc[k] > v.$gt;
    return String(doc[k]) === String(v);
  });
jest.mock("../../src/app/modules/resetToken", () => ({
  ResetToken: {
    create: async (doc: any) => (tokens.push({ ...doc }), doc),
    findOne: async (f: any) => tokens.find((t) => matches(t, f)) ?? null,
    findOneAndDelete: async (f: any) => {
      const i = tokens.findIndex((t) => matches(t, f));
      return i === -1 ? null : tokens.splice(i, 1)[0];
    },
    deleteMany: async (f: any) => void (tokens = tokens.filter((t) => !matches(t, f))),
    isExistToken: async (token: string) => tokens.find((t) => t.token === token) ?? null,
    isExpireToken: async (token: string) =>
      tokens.some((t) => t.token === token && t.expireAt > new Date()),
  },
}));

const USER_ID = "507f1f77bcf86cd799439011";
let users: any[] = [];
const findOneAndUpdate = jest.fn(async () => ({}));
const updateOne = jest.fn(async () => ({}));
const findByIdAndDelete = jest.fn(async () => ({}));
const isMatchPassword = jest.fn(async (p: string, h: string) => h === `HASH:${p}`);
const findByIdCalls: { select: string[] } = { select: [] };

const byFilter = (f: any) =>
  users.find((u) =>
    f.$or
      ? f.$or.some((c: any) => Object.entries(c).every(([k, v]) => u[k] === v))
      : Object.entries(f).every(([k, v]) => String(u[k]) === String(v)),
  ) ?? null;
/** findOne(...) that works with .select(), .lean() or a plain await. */
const docQuery = (doc: any) => {
  const q: any = {
    select: (s: string) => (findByIdCalls.select.push(String(s)), q),
    populate: () => q,
    lean: () => q,
    then: (res: any, rej: any) => Promise.resolve(doc).then(res, rej),
  };
  return q;
};
jest.mock("../../src/app/modules/user/user.model", () => ({
  User: {
    findOne: (f: any) => docQuery(byFilter(f)),
    findById: (id: any) => docQuery(users.find((u) => String(u._id) === String(id)) ?? null),
    isExistUserByEmail: async (email: string) => users.find((u) => u.email === email) ?? null,
    findOneAndUpdate: (...a: any[]) => (findOneAndUpdate as any)(...a),
    updateOne: (...a: any[]) => (updateOne as any)(...a),
    updateMany: async () => ({}),
    findByIdAndDelete: (...a: any[]) => (findByIdAndDelete as any)(...a),
    create: async (doc: any) => ({ _id: "new", ...doc }),
    isMatchPassword: (...a: any[]) => (isMatchPassword as any)(...a),
  },
}));

import { AuthService } from "../../src/app/modules/auth/auth.service";
import { AuthValidation } from "../../src/app/modules/auth/auth.validation";

const baseUser = (over: any = {}) => ({
  _id: USER_ID,
  email: "rider@x.io",
  role: "USER",
  verified: true,
  isBanned: false,
  isAdminVerifiedDriver: false,
  password: "HASH:correct-pass",
  tokenVersion: 0,
  toString() {
    return USER_ID;
  },
  ...over,
});

beforeEach(() => {
  redis.clear();
  tokens = [];
  users = [];
  findByIdCalls.select = [];
  jest.clearAllMocks();
});

const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e: any) {
    return { status: e.statusCode, message: e.message };
  }
  return null;
};

// ---------------------------------------------------------------- login
describe("POST /auth/login: no user enumeration", () => {
  const login = (email: string, password: string) =>
    errorOf(AuthService.loginUserFromDB({ email, password } as any));

  it("unknown email and wrong password give the same answer", async () => {
    users = [baseUser()];
    const unknown = await login("nobody@x.io", "whatever");
    const wrong = await login("rider@x.io", "wrong-pass");
    expect(unknown).toEqual(wrong);
  });

  it.each([
    ["unverified", { verified: false }],
    ["banned", { isBanned: true }],
    ["unapproved driver", { role: "DRIVER", isAdminVerifiedDriver: false }],
    ["social-only (no password)", { password: undefined }],
  ])("%s account + wrong password reveals nothing", async (_l, over) => {
    users = [baseUser(over)];
    const res = await login("rider@x.io", "wrong-pass");
    const unknown = await login("nobody@x.io", "wrong-pass");
    expect(res).toEqual(unknown);
  });

  it("unknown email still runs a bcrypt compare (no timing oracle)", async () => {
    await login("nobody@x.io", "whatever");
    expect(isMatchPassword).toHaveBeenCalledTimes(1);
  });

  it("correct password still gets the specific status message", async () => {
    users = [baseUser({ verified: false })];
    expect((await login("rider@x.io", "correct-pass"))?.message).toMatch(/verify/i);
  });
});

// ---------------------------------------------------------------- driver sign-in by application status
describe("POST /auth/login + social-login: which drivers may sign in", () => {
  const driver = (over: any) =>
    baseUser({ role: "DRIVER", email: "drv@x.io", ...over });
  const login = () =>
    AuthService.loginUserFromDB({ email: "drv@x.io", password: "correct-pass" } as any);

  it.each([
    ["approved", { isAdminVerifiedDriver: true, applicationStatus: "approved" }],
    // asked for more information: may sign in to fix the application
    ["info_requested", { isAdminVerifiedDriver: false, applicationStatus: "info_requested" }],
  ])("%s driver: signs in", async (_l, over) => {
    users = [driver(over)];
    const res: any = await login();
    expect(res.accessToken).toBeTruthy();
  });

  it.each([
    ["pending", { applicationStatus: "pending" }],
    ["rejected", { applicationStatus: "rejected" }],
    ["no status", {}],
    ["status text in other case", { applicationStatus: "INFO_REQUESTED" }],
  ])("%s driver: still refused", async (_l, over) => {
    users = [driver({ isAdminVerifiedDriver: false, ...over })];
    const res = await errorOf(login());
    expect(res?.status).toBe(400);
    expect(res?.message).toMatch(/admin verification/i);
  });

  it("info_requested but banned: refused", async () => {
    users = [driver({ applicationStatus: "info_requested", isBanned: true })];
    expect((await errorOf(login()))?.message).toMatch(/banned/i);
  });

  it("riders are not affected by the driver rule", async () => {
    users = [baseUser({ email: "drv@x.io", applicationStatus: "pending" })];
    const res: any = await login();
    expect(res.accessToken).toBeTruthy();
  });

  it("social login: info_requested signs in, pending is refused", async () => {
    verifyIdToken.mockResolvedValue({
      uid: "g-drv",
      email: "drv@x.io",
      email_verified: true,
      firebase: { sign_in_provider: "google.com" },
    });
    users = [driver({ socialId: "g-drv", isAdminVerifiedDriver: false, applicationStatus: "info_requested" })];
    expect(((await AuthService.socialLoginFromDB({ token: "t" } as any)) as any).accessToken).toBeTruthy();
    users = [driver({ socialId: "g-drv", isAdminVerifiedDriver: false, applicationStatus: "pending" })];
    const res = await errorOf(AuthService.socialLoginFromDB({ token: "t" } as any));
    expect(res?.message).toMatch(/admin verification/i);
  });
});

// ---------------------------------------------------------------- OTP
describe("POST /auth/verify-email: OTP brute force", () => {
  it("locks the OTP after 5 wrong guesses (the right code no longer works)", async () => {
    users = [baseUser({ verified: false })];
    redis.set("otp:rider@x.io", "654321");
    for (let i = 0; i < 5; i++) {
      await errorOf(
        AuthService.verifyEmailToDB({ email: "rider@x.io", oneTimeCode: 100000 + i } as any),
      );
    }
    const res = await errorOf(
      AuthService.verifyEmailToDB({ email: "rider@x.io", oneTimeCode: 654321 } as any),
    );
    expect(res?.status).toBe(429);
  });

  it("resending a code does not reset the attempt counter", async () => {
    users = [baseUser({ verified: false })];
    redis.set("otp:rider@x.io", "654321");
    for (let i = 0; i < 5; i++) {
      await errorOf(
        AuthService.verifyEmailToDB({ email: "rider@x.io", oneTimeCode: 100000 + i } as any),
      );
    }
    await AuthService.resendVerificationEmailToDB("rider@x.io");
    const otp = Number(redis.get("otp:rider@x.io"));
    const res = await errorOf(
      AuthService.verifyEmailToDB({ email: "rider@x.io", oneTimeCode: otp } as any),
    );
    expect(res?.status).toBe(429);
  });

  it("a parallel burst of 50 guesses gets at most 5 real checks", async () => {
    users = [baseUser({ verified: false })];
    redis.clear();
    redis.set("otp:rider@x.io", "654321");
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        errorOf(AuthService.verifyEmailToDB({ email: "rider@x.io", oneTimeCode: 200000 + i } as any)),
      ),
    );
    const checked = results.filter((r) => r?.status !== 429).length;
    expect(checked).toBeLessThanOrEqual(5);
  });

  it("OTP does not come from Math.random", async () => {
    users = [baseUser()];
    const spy = jest.spyOn(Math, "random").mockReturnValue(0);
    await AuthService.forgetPasswordToDB("rider@x.io");
    spy.mockRestore();
    // Math.random()=0 would always give 100000
    expect(Number(redis.get("otp:rider@x.io"))).not.toBe(100000);
  });
});

// ---------------------------------------------------------------- reset
describe("POST /auth/reset-password: reset token", () => {
  const getResetToken = async () => {
    users = [baseUser()];
    redis.set("otp:rider@x.io", "654321");
    const res = await AuthService.verifyEmailToDB({
      email: "rider@x.io",
      oneTimeCode: 654321,
    } as any);
    findOneAndUpdate.mockClear(); // verifyEmail itself sets isResetPassword
    return String(res.data);
  };
  const reset = (token: string) =>
    AuthService.resetPasswordToDB(token, {
      newPassword: "new-password-1",
      confirmPassword: "new-password-1",
    } as any);

  it("is single use (second reset with the same token fails)", async () => {
    const token = await getResetToken();
    await reset(token);
    expect((await errorOf(reset(token)))?.status).toBe(401);
  });

  it("is not stored in plain text (DB leak can't reset passwords)", async () => {
    const token = await getResetToken();
    expect(tokens).toHaveLength(1);
    expect(tokens[0].token).not.toBe(token);
  });

  it("an expired token fails", async () => {
    const token = await getResetToken();
    tokens[0].expireAt = new Date(Date.now() - 1000);
    expect((await errorOf(reset(token)))?.status).toBeGreaterThanOrEqual(400);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("accepts the token with a 'Bearer ' prefix too", async () => {
    const token = await getResetToken();
    await reset(`Bearer ${token}`);
    expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------- password policy
describe("password policy on reset / change", () => {
  // The service hashes before findOneAndUpdate, so the schema's minlength (8)
  // never sees the plain password: it must be checked at the request.
  it.each(["", "1", "1234567"])("reset rejects a short password %j", (pw) => {
    const r = AuthValidation.createResetPasswordZodSchema.safeParse({
      body: { newPassword: pw, confirmPassword: pw },
    });
    expect(r.success).toBe(false);
  });

  it.each(["", "1", "1234567"])("change rejects a short password %j", (pw) => {
    const r = AuthValidation.createChangePasswordZodSchema.safeParse({
      body: { currentPassword: "old-pass-1", newPassword: pw, confirmPassword: pw },
    });
    expect(r.success).toBe(false);
  });

  it("an 8+ char password is accepted", () => {
    const r = AuthValidation.createResetPasswordZodSchema.safeParse({
      body: { newPassword: "longenough", confirmPassword: "longenough" },
    });
    expect(r.success).toBe(true);
  });
});

// ---------------------------------------------------------------- social
describe("POST /auth/social-login: account linking", () => {
  it("won't link to an existing password account when the social email isn't verified", async () => {
    users = [baseUser({ socialId: undefined })];
    verifyIdToken.mockResolvedValue({
      uid: "fb-attacker",
      email: "rider@x.io",
      // Facebook/Firebase can omit email_verified for unverified emails
      firebase: { sign_in_provider: "facebook.com" },
    });
    const res = await errorOf(AuthService.socialLoginFromDB({ token: "t" } as any));
    expect(res?.status).toBe(403);
    expect(updateOne).not.toHaveBeenCalled();
  });

  it("a verified social email still links and logs in", async () => {
    users = [baseUser({ socialId: undefined })];
    verifyIdToken.mockResolvedValue({
      uid: "g-1",
      email: "rider@x.io",
      email_verified: true,
      firebase: { sign_in_provider: "google.com" },
    });
    const res = await AuthService.socialLoginFromDB({ token: "t" } as any);
    expect(res.accessToken).toBeTruthy();
  });
});

// ---------------------------------------------------------------- user details
describe("GET /auth/user/:id (admin + dispatcher)", () => {
  it.each(['{"$ne":null}', "aaaaaaaaaaaa", "not-an-id"])("rejects malformed id %j", async (id) => {
    const res = await errorOf(AuthService.getSingleUserDetailsFromDB(id));
    expect(res?.status).toBe(400);
  });

  it("hides tokens / Stripe ids / FCM token from dispatchers", async () => {
    users = [baseUser()];
    await AuthService.getSingleUserDetailsFromDB(USER_ID);
    const projection = findByIdCalls.select.join(" ");
    for (const field of [
      "tokenVersion",
      "fcmToken",
      "stripeCustomerId",
      "stripeDefaultPaymentMethodId",
      "socialId",
      "accessScope",
    ]) {
      expect(projection).toContain(`-${field}`);
    }
  });
});

// ---------------------------------------------------------------- delete
describe("DELETE /auth/delete-account", () => {
  it("requires the password when the account has one", async () => {
    users = [baseUser({ role: "SUPER_ADMIN" })];
    const res = await errorOf(AuthService.deleteUserFromDB({ id: USER_ID } as any, undefined as any));
    expect(res?.status).toBe(400);
    expect(findByIdAndDelete).not.toHaveBeenCalled();
  });
});

describe("QA-14: new driver application reaches dispatch", () => {
  beforeEach(() => notifyStaff.mockClear());

  it("a driver confirming their email raises one actionable application notice", async () => {
    users = [baseUser({ role: "DRIVER", verified: false, applicationStatus: "pending", firstName: "Dan", lastName: "Cole" })];
    redis.set("otp:rider@x.io", "654321");
    await AuthService.verifyEmailToDB({ email: "rider@x.io", oneTimeCode: 654321 } as any);
    expect(notifyStaff).toHaveBeenCalledTimes(1);
    expect(notifyStaff.mock.calls[0][0]).toMatchObject({
      event: "driver_application.submitted",
      entityType: "driver_application",
      entityId: USER_ID,
      text: "Dan Cole submitted a driver application",
    });
  });

  it("a rider confirming their email does not", async () => {
    users = [baseUser({ verified: false })];
    redis.set("otp:rider@x.io", "654321");
    await AuthService.verifyEmailToDB({ email: "rider@x.io", oneTimeCode: 654321 } as any);
    expect(notifyStaff).not.toHaveBeenCalled();
  });
});
