// System review, group 6: shared infrastructure. Attack cases first, then fixes.
jest.mock("../../src/shared/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  errorLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import fs from "fs";
import path from "path";
import QueryBuilder from "../../src/app/builder/queryBuilder";
import globalErrorHandler from "../../src/app/middlewares/globalErrorHandler";
import config from "../../src/config";
import generateOTP from "../../src/util/generateOTP";
import { checkValidID } from "../../src/shared/checkValidID";
import { sendDownload } from "../../src/helpers/sendDownload";
import { writeTabularExport } from "../../src/shared/tabularExport";
import { emailTemplate } from "../../src/shared/emailTemplate";
import * as morganModule from "../../src/shared/morgan";

// ---------- helpers ----------
const fakeQuery = () => {
  const calls: Record<string, any[]> = { find: [], sort: [], skip: [], limit: [] };
  const q: any = {
    find: (f: any) => (calls.find.push(f), q),
    sort: (s: any) => (calls.sort.push(s), q),
    skip: (s: any) => (calls.skip.push(s), q),
    limit: (l: any) => (calls.limit.push(l), q),
    select: () => q,
    getFilter: () => ({}),
    model: { countDocuments: async () => 42 },
  };
  return { q, calls };
};

const runHandler = (error: any, env = "production") => {
  const prev = config.node_env;
  (config as any).node_env = env;
  const res: any = { statusCode: 0, body: undefined };
  res.status = (c: number) => ((res.statusCode = c), res);
  res.json = (b: any) => ((res.body = b), res);
  try {
    globalErrorHandler(error, {} as any, res, () => {});
  } finally {
    (config as any).node_env = prev;
  }
  return res;
};

// ---------- QueryBuilder ----------
describe("QueryBuilder pagination bounds", () => {
  it("page=1e18 cannot produce a huge / unsafe skip", () => {
    const { q, calls } = fakeQuery();
    new QueryBuilder(q, { page: "1e18", limit: "10" }).paginate();
    expect(Number.isSafeInteger(calls.skip[0])).toBe(true);
    expect(calls.skip[0]).toBeLessThanOrEqual(100_000);
  });

  it.each([
    [{ limit: "1000000000" }, 500],
    [{ limit: "-5" }, 10],
    [{ limit: "abc" }, 10],
    [{ limit: "0" }, 10],
    [{ limit: ["5", "6"] }, 10],
  ])("limit %j -> %i", (query, expected) => {
    const { q, calls } = fakeQuery();
    new QueryBuilder(q, query as any).paginate();
    expect(calls.limit[0]).toBe(expected);
  });

  it("negative page never gives a negative skip (Mongo 500)", () => {
    const { q, calls } = fakeQuery();
    new QueryBuilder(q, { page: "-3" }).paginate();
    expect(calls.skip[0]).toBe(0);
  });

  it("pagination meta reports the capped values", async () => {
    const { q } = fakeQuery();
    const qb = new QueryBuilder(q, { page: "-2", limit: "99999" }).paginate();
    const meta = await qb.getPaginationInfo();
    expect(meta).toMatchObject({ page: 1, limit: 500, total: 42, totalPage: 1 });
  });

  it.each([
    "fcmToken",
    "-stripeCustomerId",
    "stripeDefaultPaymentMethodId",
    "socialId",
    "-otp",
    "resetToken",
    "authentication.oneTimeCode",
    "refreshToken",
  ])("blocks sort on secret field %s (ordering oracle)", (sort) => {
    const { q, calls } = fakeQuery();
    new QueryBuilder(q, { sort }).sort();
    expect(calls.sort[0]).toBe("-createdAt");
  });

  it("blocks filter on secret fields", () => {
    const { q, calls } = fakeQuery();
    new QueryBuilder(q, { fcmToken: "abc", stripeCustomerId: "cus_1", status: "x" }).filter();
    expect(calls.find[0]).toEqual({ status: "x" });
  });
});

// ---------- Global error handler ----------
describe("globalErrorHandler", () => {
  it("CastError (bad ObjectId) -> 400, no Mongoose internals", () => {
    const err = Object.assign(new Error('Cast to ObjectId failed for value "x" (type string) at path "_id" for model "Faq"'), {
      name: "CastError",
      path: "_id",
    });
    const res = runHandler(err);
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.body)).not.toMatch(/model "Faq"|Cast to ObjectId/);
  });

  it("duplicate key -> 409 without echoing the stored value", () => {
    const err = Object.assign(
      new Error('E11000 duplicate key error collection: loggistickDB.users index: email_1 dup key: { email: "victim@x.com" }'),
      { name: "MongoServerError", code: 11000, keyValue: { email: "victim@x.com" } },
    );
    const res = runHandler(err);
    expect(res.statusCode).toBe(409);
    expect(JSON.stringify(res.body)).not.toMatch(/victim@x\.com|loggistickDB|E11000/);
  });

  it("unknown errors don't leak their message in production", () => {
    const res = runHandler(new Error("connect ECONNREFUSED 127.0.0.1:6379 redis secret path /srv/app"));
    expect(res.statusCode).toBe(500);
    expect(res.body.message).toBe("Something went wrong");
    expect(JSON.stringify(res.body)).not.toMatch(/ECONNREFUSED|\/srv\/app/);
  });

  it.each(["production", "staging", "test", undefined])(
    "no stack trace unless NODE_ENV=development (%s)",
    (env) => {
      const res = runHandler(new Error("boom"), env as any);
      expect(res.body.stack).toBeUndefined();
    },
  );

  it("malformed JSON body -> 400, not 500", () => {
    const err = Object.assign(new SyntaxError("Unexpected token } in JSON at position 9"), {
      status: 400,
      statusCode: 400,
      type: "entity.parse.failed",
      expose: true,
    });
    expect(runHandler(err).statusCode).toBe(400);
  });

  it("body too large -> 413", () => {
    const err = Object.assign(new Error("request entity too large"), {
      status: 413,
      statusCode: 413,
      type: "entity.too.large",
      expose: true,
    });
    expect(runHandler(err).statusCode).toBe(413);
  });

  it("multer file too large -> 413, unexpected field -> 400", () => {
    const tooBig = Object.assign(new Error("File too large"), { name: "MulterError", code: "LIMIT_FILE_SIZE" });
    const extra = Object.assign(new Error("Unexpected field"), { name: "MulterError", code: "LIMIT_UNEXPECTED_FILE" });
    expect(runHandler(tooBig).statusCode).toBe(413);
    expect(runHandler(extra).statusCode).toBe(400);
  });

  it("keeps ApiError status + message (response shape unchanged)", () => {
    const ApiError = require("../../src/errors/ApiErrors").default;
    const res = runHandler(new ApiError(404, "FAQ not found"));
    expect(res.statusCode).toBe(404);
    expect(res.body).toMatchObject({
      success: false,
      message: "FAQ not found",
      errorMessages: [{ path: "", message: "FAQ not found" }],
    });
  });
});

// ---------- OTP ----------
describe("generateOTP", () => {
  it("uses a CSPRNG, not Math.random (predictable OTPs)", () => {
    const spy = jest.spyOn(Math, "random");
    for (let i = 0; i < 200; i++) {
      const otp = generateOTP();
      expect(otp).toBeGreaterThanOrEqual(100000);
      expect(otp).toBeLessThanOrEqual(999999);
      expect(Number.isInteger(otp)).toBe(true);
    }
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

// ---------- checkValidID ----------
describe("checkValidID", () => {
  const schema = checkValidID("id");
  it.each(['{"$ne":null}', "aaaaaaaaaaaa", "123456789012", "", "zzzzzzzzzzzzzzzzzzzzzzzz"])(
    "rejects %j (ObjectId.isValid accepts any 12-char string)",
    (value) => {
      expect(schema.safeParse(value).success).toBe(false);
    },
  );
  it("accepts a real ObjectId", () => {
    expect(schema.safeParse("507f1f77bcf86cd799439011").success).toBe(true);
  });
});

// ---------- downloads / exports ----------
describe("sendDownload", () => {
  it("filename can't break out of Content-Disposition or inject headers", () => {
    const headers: Record<string, string> = {};
    const res: any = {
      setHeader: (k: string, v: string) => (headers[k] = v),
      status: () => res,
      send: () => res,
    };
    sendDownload(res, {
      buffer: Buffer.from("x"),
      contentType: "text/csv",
      filename: 'evil".csv\r\nSet-Cookie: a=b',
    });
    const cd = headers["Content-Disposition"];
    expect(cd).not.toMatch(/[\r\n]/);
    expect(cd.match(/"/g)?.length).toBe(2); // only the wrapping quotes
  });
});

describe("CSV / Excel formula injection", () => {
  it.each(["=HYPERLINK(\"http://evil\",\"x\")", "+1+1", "@SUM(A1)", "-2+3", "\t=1"])(
    "neutralises %j in CSV",
    async (value) => {
      const file = await writeTabularExport({
        format: "csv",
        filename: "t",
        sheetName: "s",
        columns: [{ header: "Name", key: "name", width: 10 }],
        rows: [{ name: value }],
      });
      const line = file.buffer.toString("utf8").split("\r\n")[1];
      expect(line.replace(/^"/, "")).toMatch(/^'/);
    },
  );

  it("leaves numbers and normal text alone", async () => {
    const file = await writeTabularExport({
      format: "csv",
      filename: "t",
      sheetName: "s",
      columns: [
        { header: "A", key: "a", width: 10 },
        { header: "B", key: "b", width: 10 },
        { header: "C", key: "c", width: 10 },
      ],
      rows: [{ a: -12.5, b: "-12.50", c: "John" }],
    });
    expect(file.buffer.toString("utf8").split("\r\n")[1]).toBe("-12.5,-12.50,John");
  });
});

// ---------- email HTML injection ----------
describe("email templates", () => {
  it("escapes user-controlled names (phishing link in an official email)", () => {
    const mail = emailTemplate.createAccount({
      name: '<a href="https://evil.example">Verify here</a>',
      email: "o'brien@x.com",
      otp: 123456,
    } as any);
    expect(mail.html).not.toContain('<a href="https://evil.example"');
    expect(mail.html).toContain("&lt;a href=");
    expect(mail.to).toBe("o'brien@x.com"); // recipient untouched
  });

  it("escapes invitation fields and never carries a password", () => {
    const mail = emailTemplate.dispatcherInvited({
      email: "d@x.com",
      firstName: "<img src=x onerror=alert(1)>",
      lastName: "L",
      roleLabel: "Ops & Billing",
      inviteUrl: "https://dashboard.example/reset-password#invite=abc",
      loginUrl: "https://dashboard.example/login",
      expiresInHours: 48,
    });
    expect(mail.html).not.toContain("<img src=x");
    expect(mail.html).toContain("Ops &amp; Billing");
    expect(mail.html).toContain('href="https://dashboard.example/reset-password#invite=abc"');
    expect(mail.html).toContain("https://dashboard.example/login");
    expect(mail.html).not.toMatch(/password:/i);
  });
});

// ---------- logging ----------
describe("request log redaction", () => {
  it("redacts tokens / codes in logged URLs", () => {
    const redact = (morganModule as any).redactUrl as (u: string) => string;
    expect(typeof redact).toBe("function");
    const out = redact("/api/v1/auth/reset?token=abc123&otp=999999&page=2&access_token=zzz");
    expect(out).not.toMatch(/abc123|999999|zzz/);
    expect(out).toContain("page=2");
    expect(redact("/api/v1/users?page=1")).toBe("/api/v1/users?page=1");
  });
});

// ---------- app wiring (static checks: importing app boots every module) ----------
describe("app.ts hardening", () => {
  const src = fs.readFileSync(path.join(__dirname, "../../src/app.ts"), "utf8");
  it("no hard-coded session secret", () => {
    expect(src).not.toMatch(/your_secret_key/);
  });
  it("static files: no dotfiles, no directory index", () => {
    expect(src).toMatch(/express\.static\("uploads",\s*STATIC_OPTIONS\)/);
    expect(src).toMatch(/dotfiles:\s*"deny"/);
    expect(src).toMatch(/index:\s*false/);
  });
  it("trust proxy is opt-in via env (rate limit per real client behind a tunnel)", () => {
    expect(src).toMatch(/TRUST_PROXY/);
  });
});
