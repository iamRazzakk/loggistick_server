// QA-17: a dispatcher who has a dashboard page ticked must be able to use the
// APIs behind that page. These APIs used to accept only SUPER_ADMIN, so a
// dispatcher with every page ticked was still refused (Push, CMS, Transactions).

const authCalls: string[][] = [];

jest.mock("../../src/app/middlewares/auth", () => ({
  __esModule: true,
  default: (...roles: string[]) => {
    authCalls.push(roles);
    const mw: any = (_req: any, _res: any, next: any) => next();
    mw.roles = roles;
    return mw;
  },
}));
jest.mock("../../src/app/middlewares/checkDispatcherRoute", () => ({
  __esModule: true,
  default: (...routes: string[]) => {
    const mw: any = (_req: any, _res: any, next: any) => next();
    mw.guard = routes;
    return mw;
  },
  requireDispatcherAction: (action: string, ...routes: string[]) => {
    const mw: any = (_req: any, _res: any, next: any) => next();
    mw.guard = routes;
    mw.action = action;
    return mw;
  },
}));
jest.mock("../../src/app/middlewares/validateRequest", () => ({
  __esModule: true,
  default: () => (_req: any, _res: any, next: any) => next(),
}));
jest.mock("../../src/services/rate-limiter", () => {
  const pass = (_req: any, _res: any, next: any) => next();
  return new Proxy({ __esModule: true }, { get: (t: any, k) => (k in t ? t[k] : pass) });
});

// Controllers pull in models / queues; routes only need the handler references.
function mockStubModule() {
  return new Proxy(
    { __esModule: true },
    {
      get: (t: any, k) =>
        k in t ? t[k] : new Proxy({}, { get: () => (_req: any, _res: any) => undefined }),
    },
  );
}
jest.mock("../../src/app/modules/push_notification/push_notification.controller", mockStubModule);
jest.mock("../../src/app/modules/broadcast_notification/broadcast.controller", mockStubModule);
jest.mock("../../src/app/modules/faq/faq.controller", mockStubModule);
jest.mock("../../src/app/modules/rule/rule.controller", mockStubModule);
jest.mock("../../src/app/modules/payment/payment.controller", mockStubModule);
jest.mock("../../src/app/modules/company_support/company_support.controller", mockStubModule);
jest.mock(
  "../../src/app/modules/facilities_and_programs/facilities_and_programs.controller",
  mockStubModule,
);
jest.mock("../../src/app/modules/funding_sources/funding_sources.controller", mockStubModule);
jest.mock("../../src/app/modules/reports/reports.controller", mockStubModule);
jest.mock("../../src/app/modules/vehicle/vehicle.controller", mockStubModule);
jest.mock("../../src/app/modules/vehicleassign/vehicleassign.controller", mockStubModule);
jest.mock("../../src/app/modules/booking/booking.controller", mockStubModule);
jest.mock("../../src/app/modules/driverDocuments/driverDocuments.controller", mockStubModule);
jest.mock("../../src/app/modules/driverDocuments/driverDocuments.upload", () => ({
  documentUpload: (_req: any, _res: any, next: any) => next(),
}));

import { PushNotificationRoutes } from "../../src/app/modules/push_notification/push_notification.route";
import { BroadcastNotificationRoutes } from "../../src/app/modules/broadcast_notification/broadcast.route";
import { FaqRoutes } from "../../src/app/modules/faq/faq.route";
import { RuleRoutes } from "../../src/app/modules/rule/rule.route";
import { PaymentRoutes } from "../../src/app/modules/payment/payment.route";
import { CompanySupportRoutes } from "../../src/app/modules/company_support/company_support.route";
import { FacilitiesAndProgramsRoutes } from "../../src/app/modules/facilities_and_programs/facilities_and_programs.route";
import { FundingSourcesRoutes } from "../../src/app/modules/funding_sources/funding_sources.route";
import { ReportsRoutes } from "../../src/app/modules/reports/reports.route";
import { VehicleRoutes } from "../../src/app/modules/vehicle/vehicle.route";
import { VehicleAssignRoutes } from "../../src/app/modules/vehicleassign/vehicleassign.route";
import { BookingRoutes } from "../../src/app/modules/booking/booking.route";
import { DriverDocumentRoutes } from "../../src/app/modules/driverDocuments/driverDocuments.route";

type Layer = { route?: { path: string; stack: { method: string; handle: any }[] } };

const handlers = (router: any, path: string, method: string) =>
  (router.stack as Layer[])
    .filter((l) => l.route?.path === path)
    .flatMap((l) => l.route!.stack)
    .filter((s) => s.method === method)
    .map((s) => s.handle);

const rolesOf = (router: any, path: string, method: string) =>
  handlers(router, path, method).find((h) => h.roles)?.roles as string[] | undefined;
const guardOf = (router: any, path: string, method: string) =>
  handlers(router, path, method).find((h) => h.guard)?.guard as string[] | undefined;

const APP_READS = new Set(["company support read", "funding source list"]);

describe("dashboard APIs follow the dispatcher's ticked pages", () => {
  const cases: [string, any, string, string, string[]][] = [
    ["push send", PushNotificationRoutes, "/", "post", ["/push"]],
    ["push list", PushNotificationRoutes, "/", "get", ["/push"]],
    ["broadcast send", BroadcastNotificationRoutes, "/send", "post", ["/push"]],
    ["broadcast list", BroadcastNotificationRoutes, "/", "get", ["/push"]],
    ["faq create", FaqRoutes, "/", "post", ["/cms"]],
    ["faq update", FaqRoutes, "/:id", "patch", ["/cms"]],
    ["faq delete", FaqRoutes, "/:id", "delete", ["/cms"]],
    ["rule save", RuleRoutes, "/", "post", ["/cms"]],
    ["company support save", CompanySupportRoutes, "/", "post", ["/cms"]],
    ["company support read", CompanySupportRoutes, "/", "get", ["/cms", "/support"]],
    ["facility create", FacilitiesAndProgramsRoutes, "/", "post", ["/cms"]],
    ["facility update", FacilitiesAndProgramsRoutes, "/:id", "patch", ["/cms"]],
    ["facility delete", FacilitiesAndProgramsRoutes, "/:id", "delete", ["/cms"]],
    ["payments", PaymentRoutes, "/", "get", ["/transactions", "/finance"]],
    ["payment overview", PaymentRoutes, "/overview", "get", ["/transactions", "/finance"]],
    ["payment export", PaymentRoutes, "/export", "get", ["/transactions", "/finance"]],
    ["funding source create", FundingSourcesRoutes, "/", "post", ["/funding-source-setup"]],
    ["funding source update", FundingSourcesRoutes, "/:id", "patch", ["/funding-source-setup"]],
    ["funding source delete", FundingSourcesRoutes, "/:id", "delete", ["/funding-sources"]],
    [
      "funding source list",
      FundingSourcesRoutes,
      "/",
      "get",
      ["/finance", "/funding-sources", "/funding-source-setup"],
    ],
    ["report delete", ReportsRoutes, "/:id", "delete", ["/reports"]],
    ["vehicle create", VehicleRoutes, "/", "post", ["/fleet", "/fleet/:id"]],
    ["vehicle update", VehicleRoutes, "/:id", "patch", ["/fleet", "/fleet/:id"]],
    ["vehicle delete", VehicleRoutes, "/:id", "delete", ["/fleet", "/fleet/:id"]],
    ["vehicle assign", VehicleAssignRoutes, "/", "post", ["/fleet", "/fleet/:id", "/operations"]],
    ["vehicle reassign", VehicleAssignRoutes, "/:id", "patch", ["/fleet", "/fleet/:id", "/operations"]],
    ["vehicle unassign", VehicleAssignRoutes, "/:id", "delete", ["/fleet", "/fleet/:id", "/operations"]],
    ["rider trip history", BookingRoutes, "/rider/:id", "get", ["/riders"]],
    ["document category create", DriverDocumentRoutes, "/categories", "post", ["/applications"]],
    ["document category update", DriverDocumentRoutes, "/categories/:id", "patch", ["/applications"]],
    ["document category archive", DriverDocumentRoutes, "/categories/:id", "delete", ["/applications"]],
    ["document policy update", DriverDocumentRoutes, "/policy", "patch", ["/applications"]],
  ];

  it.each(cases)("%s: staff only, dispatcher needs the page", (name, router, path, method, pages) => {
    const roles = rolesOf(router, path, method);
    expect(roles).toEqual(expect.arrayContaining(["SUPER_ADMIN", "DISPATCHER"]));
    // The mobile apps also read company support and funding sources.
    if (!APP_READS.has(name)) {
      expect(roles).not.toContain("USER");
      expect(roles).not.toContain("DRIVER");
    }
    expect(guardOf(router, path, method)).toEqual(pages);
  });

  it("downloading payments needs the export permission, not just view", () => {
    const h = handlers(PaymentRoutes, "/export", "get").find((x) => x.guard);
    expect(h.action).toBe("export");
  });
});

describe("checkDispatcherRoute with several pages", () => {
  const allowed = new Set<string>();
  let checkDispatcherRoute: any;

  beforeAll(() => {
    jest.isolateModules(() => {
      jest.doMock("../../src/helpers/dispatcherRouteCache", () => ({
        getDispatcherAllowedSet: async () => allowed,
      }));
      checkDispatcherRoute = jest.requireActual(
        "../../src/app/middlewares/checkDispatcherRoute",
      ).default;
    });
  });

  const run = async (role: string, routes: string[]) => {
    const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) };
    const next = jest.fn();
    await checkDispatcherRoute(...routes)({ user: { id: "u1", role } } as any, res, next);
    return { res, next };
  };

  beforeEach(() => allowed.clear());

  it("passes when the dispatcher has any one of the pages", async () => {
    allowed.add("/cms");
    const { next, res } = await run("DISPATCHER", ["/support", "/cms"]);
    expect(next).toHaveBeenCalledWith();
    expect(res.status).not.toHaveBeenCalled();
  });

  it("refuses when the dispatcher has none of them", async () => {
    allowed.add("/bookings");
    const { next, res } = await run("DISPATCHER", ["/support", "/cms"]);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: "DISPATCHER_ROUTE_DENIED" }),
    );
  });

  it("still lets the Fleet page cover Fleet Details", async () => {
    allowed.add("/fleet");
    const { next } = await run("DISPATCHER", ["/fleet/:id"]);
    expect(next).toHaveBeenCalledWith();
  });

  it("does not check Super Admin", async () => {
    const { next } = await run("SUPER_ADMIN", ["/push"]);
    expect(next).toHaveBeenCalledWith();
  });
});
