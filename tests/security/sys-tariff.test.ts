// System review, group 2: serviceAndTariff (counties, mobility, payers) and
// funding_sources. Attack cases written first against the old code, then the
// modules were fixed until they pass.
import fs from "fs";
import os from "os";
import path from "path";

type Call = { name: string; args: any[] };

/** Chainable fake of a Mongoose query that records every call. */
const chain = (result: any, calls: Call[]) => {
  const q: any = {};
  for (const name of ["select", "sort", "skip", "limit", "populate", "lean", "where"]) {
    q[name] = (...args: any[]) => (calls.push({ name, args }), q);
  }
  q.exec = async () => result;
  q.then = (res: any, rej: any) => Promise.resolve(result).then(res, rej);
  return q;
};

const calls: Call[] = [];
let findResult: any = [];
let findOneResult: any = null;
const record =
  (name: string, result: () => any) =>
  (...args: any[]) => {
    calls.push({ name, args });
    return chain(result(), calls);
  };

const modelFake = (prefix: string) => ({
  find: record(`${prefix}.find`, () => findResult),
  findById: record(`${prefix}.findById`, () => findOneResult),
  findOne: record(`${prefix}.findOne`, () => findOneResult),
  findByIdAndUpdate: record(`${prefix}.findByIdAndUpdate`, () => findOneResult),
  create: jest.fn(async (doc: any) => ({ _id: "c1", ...doc, toObject: () => doc })),
  exists: jest.fn(async () => true),
  countDocuments: jest.fn(async () => 0),
  aggregate: jest.fn(async () => []),
  updateMany: jest.fn(async () => ({})),
});

jest.mock("../../src/redis/redis.service", () => ({
  redisService: { get: jest.fn(async () => null), post: jest.fn(), del: jest.fn() },
}));
jest.mock("../../src/app/modules/serviceAndTariff/counties/counties.model", () => ({
  County: modelFake("County"),
}));
jest.mock("../../src/app/modules/serviceAndTariff/payers/payers.model", () => ({
  Payers: modelFake("Payers"),
}));
jest.mock("../../src/app/modules/serviceAndTariff/mobility/mobility.model", () => ({
  Mobility: modelFake("Mobility"),
}));
jest.mock("../../src/app/modules/funding_sources/funding_sources.model", () => ({
  FundingSources: modelFake("FundingSources"),
}));
jest.mock("../../src/app/modules/funding_sources/funding_authorization.model", () => ({
  FundingAuthorization: modelFake("FundingAuthorization"),
  AUTHORIZATION_STATUSES: ["active", "used", "revoked"],
}));

// Route wiring: capture which upload fields each route accepts and the order
// of middlewares, without real auth / multer.
const uploadFieldCalls: any[] = [];
jest.mock("../../src/app/middlewares/fileUploaderHandlar", () => ({
  getUploadFields: (fields?: string[]) => {
    uploadFieldCalls.push(fields);
    const fn: any = (_req: any, _res: any, next: any) => next();
    fn.tag = "upload";
    return fn;
  },
  getSingleFilePath: () => undefined,
}));
jest.mock("../../src/app/middlewares/validateRequest", () => ({
  __esModule: true,
  default: () => {
    const fn: any = (_req: any, _res: any, next: any) => next();
    fn.tag = "validate";
    return fn;
  },
}));
jest.mock("../../src/app/middlewares/auth", () => ({
  __esModule: true,
  default: () => (_req: any, _res: any, next: any) => next(),
}));
jest.mock("../../src/app/middlewares/checkDispatcherRoute", () => ({
  __esModule: true,
  default: () => (_req: any, _res: any, next: any) => next(),
}));

import { parseCountyUpload } from "../../src/app/modules/serviceAndTariff/counties/counties.parseCountyUpload.utils";
import { CountiesService } from "../../src/app/modules/serviceAndTariff/counties/counties.service";
import { simplifyGeofences } from "../../src/app/modules/serviceAndTariff/counties/counties.simplify.utils";
import { MobilityServices } from "../../src/app/modules/serviceAndTariff/mobility/mobility.service";
import { PayersServices } from "../../src/app/modules/serviceAndTariff/payers/payers.service";
import { FundingSourcesServices } from "../../src/app/modules/funding_sources/funding_sources.service";
import { FundingAuthorizationServices } from "../../src/app/modules/funding_sources/funding_authorization.service";
import { CountiesRoutes } from "../../src/app/modules/serviceAndTariff/counties/counties.routes";
import { MobilityRoutes } from "../../src/app/modules/serviceAndTariff/mobility/mobility.route";

const VALID_ID = "507f1f77bcf86cd799439011";
const BAD_IDS = ["not-an-id", '{"$ne":null}', "aaaaaaaaaaaa"];

const callsNamed = (name: string) => calls.filter((c) => c.name === name);
const selectArgs = () => callsNamed("select").map((c) => String(c.args[0]));

const runMiddleware = (mw: any, req: any) =>
  new Promise<any>((resolve) => mw(req, {}, (err?: any) => resolve(err)));

const square = (lng = -77, lat = 38.9, d = 0.1) => ({
  type: "Polygon",
  coordinates: [
    [
      [lng, lat],
      [lng + d, lat],
      [lng + d, lat + d],
      [lng, lat + d],
      [lng, lat],
    ],
  ],
});

beforeEach(() => {
  calls.length = 0;
  findResult = [];
  findOneResult = null;
});

/* ------------------------------------------------------------------ */
describe("county upload parser (multipart body)", () => {
  it("strips $-operators and __proto__ smuggled in the `data` JSON field", async () => {
    const req: any = {
      body: {
        data: JSON.stringify({
          name: "X",
          $set: { payersId: "bogus" },
          __proto__: { polluted: true },
          zonePricing: { inside: { $where: "sleep(1000)" } },
        }),
      },
    };
    const err = await runMiddleware(parseCountyUpload, req);
    expect(err).toBeUndefined();
    expect(req.body.$set).toBeUndefined();
    expect(Object.getPrototypeOf(req.body)).toBe(Object.prototype);
    expect(req.body.polluted).toBeUndefined();
    expect(JSON.stringify(req.body)).not.toContain("$where");
  });

  it("strips $-operators from multipart text fields (sanitizeMongo ran before multer)", async () => {
    const req: any = { body: { name: "X", $unset: "isActive", eligibility: '{"$gt":""}' } };
    await runMiddleware(parseCountyUpload, req);
    expect(req.body.$unset).toBeUndefined();
    expect(JSON.stringify(req.body)).not.toContain("$gt");
  });

  it.each([
    ["numbers instead of rings", { type: "Polygon", coordinates: [1, 2, 3] }],
    ["string positions", { type: "Polygon", coordinates: [[["a", "b"], ["c", "d"], ["e", "f"], ["a", "b"]]] }],
    ["NaN / out-of-range", { type: "Polygon", coordinates: [[[-77, 38], [500, 38], [-77, 99], [-77, 38]]] }],
    ["ring too short", { type: "Polygon", coordinates: [[[-77, 38], [-76, 38], [-77, 38]]] }],
    ["bad multipolygon", { type: "MultiPolygon", coordinates: [[1, 2]] }],
  ])("rejects malformed geometry (%s) with 400, not a 500 crash", async (_label, geometry) => {
    const req: any = { body: { geofences: JSON.stringify([{ name: "A", geometry }]) } };
    const err = await runMiddleware(parseCountyUpload, req);
    expect(err?.statusCode).toBe(400);
  });

  it("rejects a boundary file with too many points (CPU/memory DoS)", async () => {
    const ring: number[][] = [];
    for (let i = 0; i < 3_000_001; i++) ring.push([-77 + (i % 1000) * 1e-5, 38 + Math.floor(i / 1000) * 1e-5]);
    ring.push(ring[0]);
    const req: any = { body: { geofences: [{ name: "big", geometry: { type: "Polygon", coordinates: [ring] } }] } };
    const err = await runMiddleware(parseCountyUpload, req);
    expect([400, 413]).toContain(err?.statusCode);
  });

  it("accepts a valid geofence unchanged", async () => {
    const req: any = { body: { geofences: [{ name: "A", geometry: square() }] } };
    const err = await runMiddleware(parseCountyUpload, req);
    expect(err).toBeUndefined();
    expect(req.body.geofences).toHaveLength(1);
  });

  it("deletes every uploaded file, not just the first (disk fill)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tariff-"));
    const mk = (name: string, body: string) => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, body);
      return { path: p, originalname: name };
    };
    const geo = JSON.stringify(square());
    const files = {
      file: [mk("a.json", geo), mk("b.json", geo)],
      doc: [mk("c.json", geo)],
      media: [mk("d.mp4", "x")],
    };
    await runMiddleware(parseCountyUpload, { body: {}, files });
    await new Promise((r) => setTimeout(r, 50));
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
describe("geofence simplify complexity", () => {
  // Zigzag: every RDP split is lopsided and every point is kept — the worst case.
  const zigzag = (n: number) => {
    const ring: number[][] = [];
    for (let i = 0; i < n; i++) ring.push([-77 + i * 1e-4, 38.9 + (i % 2 ? 1e-3 * (1 + i / n) : 0)]);
    ring.push([-77 + n * 1e-4, 38.8]);
    ring.push(ring[0]);
    return ring;
  };
  const bestTime = (n: number) => {
    let best = Infinity;
    for (let run = 0; run < 2; run++) {
      const ring = zigzag(n);
      const t = process.hrtime.bigint();
      simplifyGeofences([{ name: "z", isActive: true, geometry: { type: "Polygon", coordinates: [ring] } as any }]);
      best = Math.min(best, Number(process.hrtime.bigint() - t) / 1e6);
    }
    return best;
  };

  it("adversarial zigzag ring scales ~linearly, not quadratically", () => {
    // 4× the points: linear ≈ 4× the time, the old O(n²) code ≈ 16×
    // (measured before the fix: 10k → 0.3 s, 40k → 4.6 s, ratio 15.4).
    // A ratio test is robust to a busy CI machine; absolute ms are not.
    const small = bestTime(10_000);
    const large = bestTime(40_000);
    expect(large / small).toBeLessThan(8);
  });
});

/* ------------------------------------------------------------------ */
describe("route wiring", () => {
  const layerOf = (router: any, routePath: string, method: string) =>
    router.stack.find((l: any) => l.route?.path === routePath && l.route.methods[method]).route.stack.map(
      (s: any) => s.handle,
    );

  it("county and mobility uploads accept only their own fields (no 500 MB `media`)", () => {
    // [counties POST, counties PATCH, mobility POST, mobility PATCH]
    expect(uploadFieldCalls).toHaveLength(4);
    for (const fields of uploadFieldCalls) {
      expect(Array.isArray(fields) && fields.length).toBeTruthy();
      expect(fields).not.toContain("media");
    }
  });

  it("mobility PATCH validates AFTER multer parsed the body (not an empty body)", () => {
    const handles = layerOf(MobilityRoutes, "/:id", "patch");
    const uploadAt = handles.findIndex((h: any) => h.tag === "upload");
    const validateAt = handles.findIndex((h: any) => h.tag === "validate");
    expect(uploadAt).toBeGreaterThanOrEqual(0);
    expect(validateAt).toBeGreaterThan(uploadAt);
  });

  it("county routes still mounted", () => {
    expect(layerOf(CountiesRoutes, "/:id", "patch").length).toBeGreaterThan(0);
  });
});

/* ------------------------------------------------------------------ */
describe("counties service", () => {
  it("public list: ?fields= cannot pull geometry or rate cards (anonymous endpoint)", async () => {
    await CountiesService.getAllCountiesFromDB(
      undefined,
      "name,geofences,coversAreasGeoJSON,zonePricing,pricingRules,flat_rate_price,programRules.tripReasons",
    );
    const selected = selectArgs().join(" ");
    expect(selected).toContain("name");
    expect(selected).toContain("programRules.tripReasons");
    expect(selected).not.toMatch(/geofences|coversAreasGeoJSON|zonePricing|pricingRules|flat_rate/);
  });

  it("public list: the dashboard/app field sets still work", async () => {
    await CountiesService.getAllCountiesFromDB(undefined, "name,isActive,payersId,programRules");
    expect(selectArgs()[0]).toBe("name isActive payersId programRules");
  });

  it("public list: caps the number of ids in ?countyId=", async () => {
    const ids = Array.from({ length: 500 }, () => VALID_ID).join(",");
    await CountiesService.getAllCountiesFromDB(ids, "name");
    const filter = callsNamed("County.find")[0].args[0];
    expect(filter._id.$in.length).toBeLessThanOrEqual(100);
  });

  it("check-location never ships geofence geometry (MBs per call)", async () => {
    await CountiesService.findCountyByLocationFromDB(-77, 38.9);
    const selected = selectArgs().join(" ");
    expect(selected).toContain("-geofences.geometry");
    expect(selected).toContain("-coversAreasGeoJSON");
  });

  it.each([
    [200, 0],
    [0, 200],
    [NaN, 0],
  ])("check-location rejects out-of-range lng=%p lat=%p", async (lng, lat) => {
    await expect(CountiesService.findCountyByLocationFromDB(lng, lat)).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it.each(BAD_IDS)("single county rejects bad id %j with 400 (no CastError/500)", async (id) => {
    await expect(CountiesService.getSingleCountyFromDB(id)).rejects.toMatchObject({ statusCode: 400 });
    expect(callsNamed("County.findById")).toHaveLength(0);
  });

  it("single county for a rider/driver omits geometry; staff get the full contract", async () => {
    findOneResult = { _id: VALID_ID };
    await (CountiesService.getSingleCountyFromDB as any)(VALID_ID, "USER");
    expect(selectArgs().join(" ")).toContain("-geofences.geometry");
    calls.length = 0;
    await (CountiesService.getSingleCountyFromDB as any)(VALID_ID, "SUPER_ADMIN");
    expect(selectArgs().join(" ")).not.toContain("-geofences.geometry");
  });

  it.each(BAD_IDS)("update/delete county reject bad id %j with 400", async (id) => {
    await expect(CountiesService.updateCountiesFromDB(id, { name: "x" } as any)).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(CountiesService.deleteCountiesFromDB(id)).rejects.toMatchObject({ statusCode: 400 });
  });
});

/* ------------------------------------------------------------------ */
describe("mobility", () => {
  it("update writes only name/price/icon/status (no forged creator/deletedUser)", async () => {
    findOneResult = { _id: VALID_ID };
    await MobilityServices.updateMobilityFromDB(VALID_ID, {
      name: "Wheelchair",
      price: 5,
      creator: "attacker",
      deletedUser: "attacker",
    } as any);
    const [, update, options] = callsNamed("Mobility.findByIdAndUpdate")[0].args;
    expect(update).toEqual({ name: "Wheelchair", price: 5 });
    expect(options).toMatchObject({ runValidators: true });
  });

  it("create ignores a forged deletedUser and always uses the caller as creator", async () => {
    const { Mobility } = jest.requireMock("../../src/app/modules/serviceAndTariff/mobility/mobility.model");
    await MobilityServices.createMobilityIntoDB(
      { name: "A", price: 1, creator: "x", deletedUser: "x", status: true } as any,
      { id: VALID_ID } as any,
    );
    expect(Mobility.create.mock.calls[0][0]).toEqual({ name: "A", price: 1, status: true, creator: VALID_ID });
  });

  it.each([NaN, -1, Infinity])("update rejects price %p", async (price) => {
    await expect(MobilityServices.updateMobilityFromDB(VALID_ID, { price } as any)).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it.each(BAD_IDS)("single/update/delete reject bad id %j with 400", async (id) => {
    await expect(MobilityServices.getSingleMobilityFromDB(id)).rejects.toMatchObject({ statusCode: 400 });
    await expect(MobilityServices.updateMobilityFromDB(id, { name: "a" } as any)).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(MobilityServices.deleteMobilityFromDB(id, {} as any)).rejects.toMatchObject({ statusCode: 400 });
  });
});

/* ------------------------------------------------------------------ */
describe("payers", () => {
  it("update writes only name/type/isActive and runs validators", async () => {
    findOneResult = { _id: VALID_ID };
    await PayersServices.updatePayersFromDB(VALID_ID, {
      name: "P",
      type: "hacked",
      _id: "other",
      extra: 1,
    } as any);
    const [, update, options] = callsNamed("Payers.findByIdAndUpdate")[0].args;
    expect(update).toEqual({ name: "P", type: "hacked" });
    expect(options).toMatchObject({ runValidators: true });
  });

  it.each(BAD_IDS)("single/update/delete reject bad id %j with 400", async (id) => {
    await expect(PayersServices.getSinglePayersFromDB(id)).rejects.toMatchObject({ statusCode: 400 });
    await expect(PayersServices.updatePayersFromDB(id, { name: "a" } as any)).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(PayersServices.deletePayersFromDB(id)).rejects.toMatchObject({ statusCode: 400 });
  });
});

/* ------------------------------------------------------------------ */
describe("funding sources", () => {
  it("update can't revive a removed source via isDeleted (skips the cascade)", async () => {
    findOneResult = { _id: VALID_ID };
    await FundingSourcesServices.updateFundingSourcesInDB(VALID_ID, {
      name: "N",
      isDeleted: false,
      _id: "x",
    } as any);
    const [, update, options] = callsNamed("FundingSources.findByIdAndUpdate")[0].args;
    expect(update).toEqual({ name: "N" });
    expect(options).toMatchObject({ runValidators: true });
  });

  it("create can't set isDeleted", async () => {
    const { FundingSources } = jest.requireMock("../../src/app/modules/funding_sources/funding_sources.model");
    FundingSources.create.mockClear();
    await FundingSourcesServices.createFundingSourcesIntoDB({
      name: "N",
      type: "county",
      status: true,
      isDeleted: true,
    } as any);
    expect(FundingSources.create.mock.calls[0][0]).not.toHaveProperty("isDeleted");
  });

  it.each(BAD_IDS)("single/update reject bad id %j with 400", async (id) => {
    await expect(FundingSourcesServices.getSingleFundingSourcesFromDB(id)).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(FundingSourcesServices.updateFundingSourcesInDB(id, { name: "a" } as any)).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it("authorization list caps page so skip stays bounded", async () => {
    await FundingAuthorizationServices.listAuthorizations(VALID_ID, { page: "1e18", limit: "200" });
    const skip = Number(callsNamed("skip")[0].args[0]);
    expect(Number.isSafeInteger(skip)).toBe(true);
    expect(skip).toBeLessThanOrEqual(200_000);
  });
});
