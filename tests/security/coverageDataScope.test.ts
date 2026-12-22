// QA-17 data scope on coverage: a Chesterfield dispatcher sees and edits only
// Chesterfield (Funding Source), its organization and its funding program.
// Adding a new one needs all data. Anonymous callers of the public Funding
// Source list (rider app sign-up) are unchanged.

import { Types } from "mongoose";

const CHESTERFIELD = new Types.ObjectId("64b7f0c2a1b2c3d4e5f6c001");
const FULTON = "64b7f0c2a1b2c3d4e5f6c002";
const PAYER_IN = "64b7f0c2a1b2c3d4e5f6e001";
const PAYER_OUT = "64b7f0c2a1b2c3d4e5f6e002";
const PROGRAM_IN = "64b7f0c2a1b2c3d4e5f6f001";
const PROGRAM_DEFAULT = "64b7f0c2a1b2c3d4e5f6f002";
const PROGRAM_OUT = "64b7f0c2a1b2c3d4e5f6f003";
const scoped = { id: "64b7f0c2a1b2c3d4e5f6a001", role: "DISPATCHER" };
const admin = { id: "64b7f0c2a1b2c3d4e5f6a002", role: "SUPER_ADMIN" };
const SCOPE = { countyIds: [CHESTERFIELD], includePrivatePay: false };

jest.mock("../../src/config/redis.config", () => ({ __esModule: true, default: {}, RedisClient: {} }));
jest.mock("../../src/app/modules/user", () => ({ User: {} }));
jest.mock("../../src/helpers/dataScope", () => ({
  ...jest.requireActual("../../src/helpers/dataScope"),
  getDataScope: async (actor: any) => (actor?.role === "DISPATCHER" ? SCOPE : null),
  invalidateDataScope: jest.fn(),
}));

const countyDistinct = jest.fn(async (field: string, _q?: any) =>
  field === "payersId" ? [PAYER_IN] : [PROGRAM_IN],
);
const CountyMock = { distinct: (f: string, q: any) => countyDistinct(f, q) };
jest.mock("../../src/app/modules/serviceAndTariff/counties/counties.model", () => ({ County: CountyMock }));
jest.mock("../../src/app/modules/serviceAndTariff", () => ({ County: CountyMock }));
jest.mock("../../src/app/modules/funding_sources/funding_sources.model", () => ({
  FundingSources: { distinct: async () => [PROGRAM_DEFAULT] },
}));

const counties = {
  getAllCountiesFromDB: jest.fn(async () => [{ _id: CHESTERFIELD }, { _id: FULTON }]),
  getSingleCountyFromDB: jest.fn(async (id: string) => ({ _id: id })),
  createCountiesIntoDB: jest.fn(async () => ({})),
  updateCountiesFromDB: jest.fn(async () => ({})),
  deleteCountiesFromDB: jest.fn(async () => ({})),
};
jest.mock("../../src/app/modules/serviceAndTariff/counties/counties.service", () => ({
  CountiesService: counties,
}));
const payers = {
  getAllPayersFromDB: jest.fn(async () => [{ _id: PAYER_IN }, { _id: PAYER_OUT }]),
  getSinglePayersFromDB: jest.fn(async (id: string) => ({ _id: id })),
  createPayersIntoDB: jest.fn(async () => ({})),
};
jest.mock("../../src/app/modules/serviceAndTariff/payers/payers.service", () => ({
  PayersServices: payers,
}));
const programs = {
  getAllFundingSourcesFromDB: jest.fn(async () => [
    { _id: PROGRAM_IN },
    { _id: PROGRAM_DEFAULT },
    { _id: PROGRAM_OUT },
  ]),
  getSingleFundingSourceFromDB: jest.fn(async (id: string) => ({ _id: id })),
};
jest.mock("../../src/app/modules/funding_sources/funding_sources.service", () => ({
  FundingSourcesServices: new Proxy(programs, {
    get: (t: any, k: string) => t[k] ?? jest.fn(async () => ({})),
  }),
}));

let authOutcome: "staff" | "forbidden" = "staff";
jest.mock("../../src/app/middlewares/auth", () => ({
  __esModule: true,
  default: () => (req: any, _res: any, next: any) => {
    req.user = { id: scoped.id, role: authOutcome === "staff" ? "DISPATCHER" : "USER" };
    if (authOutcome === "forbidden") return next(new Error("forbidden"));
    next();
  },
}));

import { CountiesController } from "../../src/app/modules/serviceAndTariff/counties/counties.controller";
import { PayersController } from "../../src/app/modules/serviceAndTariff/payers/payers.controller";
import { FundingSourcesController } from "../../src/app/modules/funding_sources/funding_sources.controller";
import optionalStaffAuth from "../../src/app/middlewares/optionalStaffAuth";

/** Runs a catchAsync handler; resolves with the response body or the error. */
const run = (handler: any, req: any) =>
  new Promise<{ body?: any; error?: any }>((resolve) => {
    const res: any = {
      status: () => res,
      json: (body: any) => resolve({ body }),
      setHeader: () => res,
    };
    handler({ query: {}, params: {}, body: {}, ...req }, res, (error: any) => resolve({ error }));
  });

const ids = (rows: any[]) => rows.map((r) => String(r._id));

beforeEach(() => {
  authOutcome = "staff";
  jest.clearAllMocks();
});

describe("Funding Sources (County)", () => {
  it("the list shows a scoped user only their Funding Sources", async () => {
    const { body } = await run(CountiesController.getAllCounties, { user: scoped });
    expect(ids(body.data)).toEqual([String(CHESTERFIELD)]);
  });

  it("anonymous and unscoped callers get the full list", async () => {
    expect(ids((await run(CountiesController.getAllCounties, {})).body.data)).toHaveLength(2);
    expect(ids((await run(CountiesController.getAllCounties, { user: admin })).body.data)).toHaveLength(2);
  });

  it("another Funding Source answers 404 for detail, edit and delete", async () => {
    for (const handler of [
      CountiesController.getSingleCounty,
      CountiesController.updateCounties,
      CountiesController.deleteCounties,
    ]) {
      const { error } = await run(handler, { user: scoped, params: { id: FULTON } });
      expect(error).toMatchObject({ statusCode: 404, message: "County not found" });
    }
    expect(counties.updateCountiesFromDB).not.toHaveBeenCalled();
    expect(counties.deleteCountiesFromDB).not.toHaveBeenCalled();
  });

  it("own Funding Source opens normally", async () => {
    const { body } = await run(CountiesController.getSingleCounty, {
      user: scoped,
      params: { id: String(CHESTERFIELD) },
    });
    expect(body.data).toEqual({ _id: String(CHESTERFIELD) });
  });

  it("adding a Funding Source needs all data", async () => {
    const { error } = await run(CountiesController.createCounties, { user: scoped });
    expect(error).toMatchObject({ statusCode: 403 });
    expect(counties.createCountiesIntoDB).not.toHaveBeenCalled();
    await run(CountiesController.createCounties, { user: admin });
    expect(counties.createCountiesIntoDB).toHaveBeenCalledTimes(1);
  });
});

describe("organizations (Payers)", () => {
  it("lists only organizations paying for the user's Funding Sources", async () => {
    const { body } = await run(PayersController.getAllPayers, { user: scoped });
    expect(ids(body.data)).toEqual([PAYER_IN]);
    expect(countyDistinct).toHaveBeenCalledWith("payersId", { _id: { $in: [CHESTERFIELD] } });
  });

  it("another organization answers 404; adding one needs all data", async () => {
    const { error } = await run(PayersController.getSinglePayers, {
      user: scoped,
      params: { id: PAYER_OUT },
    });
    expect(error).toMatchObject({ statusCode: 404 });
    const created = await run(PayersController.createPayers, { user: scoped });
    expect(created.error).toMatchObject({ statusCode: 403 });
    expect(payers.createPayersIntoDB).not.toHaveBeenCalled();
  });

  it("unscoped users see every organization", async () => {
    const { body } = await run(PayersController.getAllPayers, { user: admin });
    expect(ids(body.data)).toEqual([PAYER_IN, PAYER_OUT]);
  });
});

describe("funding programs", () => {
  it("lists programs linked to the user's Funding Sources (either way)", async () => {
    const { body } = await run(FundingSourcesController.getAllFundingSources, { user: scoped });
    expect(ids(body.data)).toEqual([PROGRAM_IN, PROGRAM_DEFAULT]);
  });

  it("another program answers 404", async () => {
    const { error } = await run(FundingSourcesController.getSingleFundingSources, {
      user: scoped,
      params: { id: PROGRAM_OUT },
    });
    expect(error).toMatchObject({ statusCode: 404 });
  });
});

describe("optionalStaffAuth", () => {
  it("keeps a valid staff session", async () => {
    const req: any = {};
    const next = jest.fn();
    optionalStaffAuth(req, {} as any, next);
    expect(req.user).toMatchObject({ role: "DISPATCHER" });
    expect(next).toHaveBeenCalledWith();
  });

  it("never rejects: any other caller stays anonymous", async () => {
    authOutcome = "forbidden";
    const req: any = {};
    const next = jest.fn();
    optionalStaffAuth(req, {} as any, next);
    expect(req.user).toBeUndefined();
    expect(next).toHaveBeenCalledWith();
  });
});
