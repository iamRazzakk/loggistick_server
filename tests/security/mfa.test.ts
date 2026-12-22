// Phase 3 MFA flow: who is asked for a code, the code step, setup, recovery
// codes, replay, turning off, and the Super Admin reset.

const mfaConfig = { issuer: "LOGISS RIDES", encryptionKey: undefined as string | undefined, required: false };
jest.mock("../../src/config", () => ({
  __esModule: true,
  default: {
    jwt: { secret: "test-jwt-secret", issuer: "logiss", audience: "logiss-clients" },
    mfa: mfaConfig,
  },
}));

const STAFF_ID = "64b7f0c2a1b2c3d4e5f6a001";
const ADMIN_ID = "64b7f0c2a1b2c3d4e5f6a002";
let doc: any;
const updateOne = jest.fn(async (filter: any, update: any) => {
  // Minimal emulation of the conditional writes the service relies on.
  if (filter["mfa.recoveryCodes"] && !doc.mfa?.recoveryCodes?.includes(filter["mfa.recoveryCodes"])) {
    return { modifiedCount: 0 };
  }
  const guard = filter.$or?.[1]?.["mfa.lastUsedStep"]?.$lt;
  if (guard !== undefined && doc.mfa?.lastUsedStep != null && !(doc.mfa.lastUsedStep < guard)) {
    return { modifiedCount: 0 };
  }
  for (const [k, v] of Object.entries(update.$set ?? {})) {
    const [, field] = k.split(".");
    doc.mfa = { ...(doc.mfa ?? {}), [field]: v };
  }
  for (const k of Object.keys(update.$unset ?? {})) {
    if (k === "mfa") doc.mfa = undefined;
    else delete doc.mfa?.[k.split(".")[1]];
  }
  if (update.$pull?.["mfa.recoveryCodes"]) {
    doc.mfa.recoveryCodes = doc.mfa.recoveryCodes.filter((c: string) => c !== update.$pull["mfa.recoveryCodes"]);
  }
  if (update.$inc?.tokenVersion) doc.tokenVersion = (doc.tokenVersion ?? 0) + update.$inc.tokenVersion;
  return { modifiedCount: 1 };
});
const findById = jest.fn((_id: string) => {
  const q: any = {
    select: () => q,
    lean: async () => doc,
    then: (res: any, rej: any) => Promise.resolve(doc).then(res, rej),
  };
  return q;
});
jest.mock("../../src/app/modules/user", () => ({
  User: { findById: (id: string) => findById(id), updateOne: (f: any, u: any) => updateOne(f, u) },
  holdsRole: (user: any, role: string) => user.role === role || (user.extraRoles ?? []).includes(role),
}));
const systemLog = jest.fn(async (..._a: any[]) => null);
jest.mock("../../src/app/modules/systemLog", () => ({
  SystemLogServices: { createSystemLogIntoDB: (...a: any[]) => systemLog(...a) },
}));
const issueSession = jest.fn(async (_u: any, role: string) => ({ role, accessToken: "ACCESS", refreshToken: "REFRESH" }));
jest.mock("../../src/app/modules/auth/auth.session.service", () => ({
  issueSession: (u: any, r: string) => issueSession(u, r),
}));

import { jwtHelpers } from "../../src/helpers/jwtHelper";
import { currentStep, encryptSecret, generateTotpSecret, hashRecoveryCode, totpAt } from "../../src/helpers/totp";
import {
  confirmMfaSetup,
  disableMfa,
  getMfaStatus,
  mfaChallengeFor,
  resetUserMfa,
  startMfaSetup,
  verifyMfaLogin,
} from "../../src/app/modules/auth/auth.mfa.service";

const staff = { id: STAFF_ID, role: "DISPATCHER", email: "ops@example.com" };
let secret: string;
const enabledDoc = (over: any = {}) => {
  secret = generateTotpSecret();
  return {
    _id: STAFF_ID,
    email: "ops@example.com",
    role: "DISPATCHER",
    tokenVersion: 3,
    mfa: {
      enabled: true,
      secret: encryptSecret(secret),
      recoveryCodes: [hashRecoveryCode("abcde-fghjk")],
      ...over,
    },
  };
};
const nowCode = () => totpAt(secret, currentStep());
const loginToken = () =>
  (mfaChallengeFor(doc, "DISPATCHER") as { mfaToken: string }).mfaToken;

beforeEach(() => {
  jest.clearAllMocks();
  mfaConfig.required = false;
  doc = enabledDoc();
});

describe("who is asked for a code", () => {
  it("app roles never", () => {
    expect(mfaChallengeFor(doc, "USER")).toBeNull();
    expect(mfaChallengeFor(doc, "DRIVER")).toBeNull();
  });

  it("staff with MFA on get a login step, not a session", () => {
    const c = mfaChallengeFor(doc, "SUPER_ADMIN") as any;
    expect(c).toMatchObject({ mfaRequired: true, role: "SUPER_ADMIN" });
    expect(c.accessToken).toBeUndefined();
    // The MFA token is not an access token.
    expect(() => jwtHelpers.verifyAccessToken(c.mfaToken)).toThrow();
  });

  it("staff without MFA: nothing, unless MFA is required (then setup)", () => {
    doc = { _id: STAFF_ID, role: "DISPATCHER" };
    expect(mfaChallengeFor(doc, "DISPATCHER")).toBeNull();
    mfaConfig.required = true;
    expect(mfaChallengeFor(doc, "DISPATCHER")).toMatchObject({ mfaSetupRequired: true });
  });
});

describe("code step at login", () => {
  it("a correct code starts the session", async () => {
    const result = await verifyMfaLogin(loginToken(), nowCode());
    expect(result).toMatchObject({ accessToken: "ACCESS", refreshToken: "REFRESH" });
    expect(issueSession).toHaveBeenCalledWith(doc, "DISPATCHER");
  });

  it("the same code can't be used twice", async () => {
    const token = loginToken();
    const code = nowCode();
    await verifyMfaLogin(token, code);
    await expect(verifyMfaLogin(token, code)).rejects.toMatchObject({ statusCode: 401 });
  });

  it("a wrong code, a setup token or an old session (password changed) is refused", async () => {
    await expect(verifyMfaLogin(loginToken(), "000000")).rejects.toMatchObject({ statusCode: 401 });
    const setup = jwtHelpers.createMfaToken({ id: STAFF_ID, role: "DISPATCHER", tokenVersion: 3, purpose: "setup" });
    await expect(verifyMfaLogin(setup, nowCode())).rejects.toMatchObject({ statusCode: 401 });
    const token = loginToken();
    doc.tokenVersion = 4;
    await expect(verifyMfaLogin(token, nowCode())).rejects.toMatchObject({ statusCode: 401 });
    expect(issueSession).not.toHaveBeenCalled();
  });

  it("a recovery code works once and is logged", async () => {
    const result = await verifyMfaLogin(loginToken(), "ABCDE FGHJK");
    expect(result).toMatchObject({ accessToken: "ACCESS", recoveryCodesLeft: 0 });
    expect(doc.mfa.recoveryCodes).toEqual([]);
    expect(systemLog).toHaveBeenCalledTimes(1);
    await expect(verifyMfaLogin(loginToken(), "abcde-fghjk")).rejects.toMatchObject({ statusCode: 401 });
  });
});

describe("setup", () => {
  beforeEach(() => {
    doc = { _id: STAFF_ID, email: "ops@example.com", role: "DISPATCHER", tokenVersion: 0 };
  });

  it("start gives a secret + otpauth link; the first code turns MFA on with 10 recovery codes", async () => {
    const started = await startMfaSetup(staff);
    expect(started.otpauthUrl).toContain(`secret=${started.secret}`);
    expect(doc.mfa.enabled).toBeUndefined();
    expect(doc.mfa.pendingSecret).not.toContain(started.secret);

    const code = totpAt(started.secret, currentStep());
    const done = (await confirmMfaSetup(staff, code)) as any;
    expect(done.recoveryCodes).toHaveLength(10);
    expect(done.accessToken).toBeUndefined(); // already signed in
    expect(doc.mfa.enabled).toBe(true);
    expect(doc.mfa.pendingSecret).toBeUndefined();
    expect(doc.mfa.recoveryCodes).toEqual(done.recoveryCodes.map(hashRecoveryCode));
    expect(systemLog.mock.calls[0][0]).toMatchObject({ description: "MFA turned on (authenticator app)" });
    expect(JSON.stringify(systemLog.mock.calls)).not.toContain(started.secret);
  });

  it("a wrong first code leaves MFA off", async () => {
    await startMfaSetup(staff);
    await expect(confirmMfaSetup(staff, "000000")).rejects.toMatchObject({ statusCode: 401 });
    expect(doc.mfa.enabled).toBeUndefined();
  });

  it("required MFA: set up during login with the setup token, then the session starts", async () => {
    mfaConfig.required = true;
    const { mfaToken } = mfaChallengeFor(doc, "DISPATCHER") as { mfaToken: string };
    const started = await startMfaSetup(undefined, mfaToken);
    const done = (await confirmMfaSetup(undefined, totpAt(started.secret, currentStep()), mfaToken)) as any;
    expect(done).toMatchObject({ accessToken: "ACCESS", refreshToken: "REFRESH" });
  });

  it("app accounts can't set it up", async () => {
    await expect(startMfaSetup({ id: STAFF_ID, role: "USER" })).rejects.toMatchObject({ statusCode: 403 });
  });

  it("can't start over while on", async () => {
    doc = enabledDoc();
    await expect(startMfaSetup(staff)).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe("turning off and reset", () => {
  it("off needs a current code", async () => {
    await expect(disableMfa(staff, "000000")).rejects.toMatchObject({ statusCode: 401 });
    await disableMfa(staff, nowCode());
    expect(doc.mfa).toBeUndefined();
  });

  it("can't be turned off while required", async () => {
    mfaConfig.required = true;
    await expect(disableMfa(staff, nowCode())).rejects.toMatchObject({ statusCode: 403 });
  });

  it("status never shows secrets", async () => {
    const status = await getMfaStatus(staff);
    expect(status).toEqual({ enabled: true, enabledAt: null, recoveryCodesLeft: 1, required: false });
  });

  it("only a Super Admin resets someone else; their sessions end", async () => {
    await expect(resetUserMfa(staff, STAFF_ID)).rejects.toMatchObject({ statusCode: 403 });
    const admin = { id: ADMIN_ID, role: "SUPER_ADMIN" };
    await expect(resetUserMfa({ ...admin, id: STAFF_ID }, STAFF_ID)).rejects.toMatchObject({ statusCode: 400 });
    await resetUserMfa(admin, STAFF_ID);
    expect(doc.mfa).toBeUndefined();
    expect(doc.tokenVersion).toBe(4);
    expect(systemLog.mock.calls.pop()![0]).toMatchObject({
      changes: [{ field: "mfa.enabled", before: true, after: false }],
    });
  });
});
