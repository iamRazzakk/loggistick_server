// GROUP 4 (fleet): who may call which route. auth() / checkDispatcherRoute()
// are replaced by recorders so the route files can be inspected without a DB.

const authCalls: string[][] = [];
const guardCalls: string[] = [];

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
  default: (route: string) => {
    guardCalls.push(route);
    const mw: any = (_req: any, _res: any, next: any) => next();
    mw.guard = route;
    return mw;
  },
}));
jest.mock("../../src/app/middlewares/validateRequest", () => ({
  __esModule: true,
  default: () => (_req: any, _res: any, next: any) => next(),
}));
// Controllers pull in models / queues; routes only need the handler references.
const stubController = new Proxy({}, { get: () => (_req: any, _res: any) => undefined });
jest.mock("../../src/app/modules/vehicle/vehicle.controller", () => ({
  VehicleController: stubController,
}));
jest.mock("../../src/app/modules/systemLog/systemLog.controller", () => ({
  SystemLogController: stubController,
}));

type Layer = { route?: { path: string; stack: { method: string; handle: any }[] } };

const routeMiddleware = (router: any, path: string, method: string) => {
  const layer = (router.stack as Layer[]).find((l) => l.route?.path === path);
  return (layer?.route?.stack ?? []).filter((s) => s.method === method).map((s) => s.handle);
};
const rolesOf = (router: any, path: string, method: string) =>
  routeMiddleware(router, path, method).find((h) => h.roles)?.roles as string[];
const guardOf = (router: any, path: string, method: string) =>
  routeMiddleware(router, path, method).find((h) => h.guard)?.guard as string | undefined;

import { VehicleRoutes } from "../../src/app/modules/vehicle/vehicle.route";
import { SystemLogRoutes } from "../../src/app/modules/systemLog/systemLog.route";

describe("vehicle routes", () => {
  // Riders and drivers have no vehicle screen; the list carries VINs,
  // insurance policy numbers and the assigned driver's contact details.
  it.each([
    ["/", "get"],
    ["/:id", "get"],
  ])("%s %s is staff-only", (path, method) => {
    const roles = rolesOf(VehicleRoutes, path, method);
    expect(roles).toBeDefined();
    expect(roles).not.toContain("USER");
    expect(roles).not.toContain("DRIVER");
  });
});

describe("system log routes", () => {
  it.each(["/", "/actor-roles"])(
    "%s needs the dispatcher's System Logs permission",
    (path) => {
      expect(guardOf(SystemLogRoutes, path, "get")).toBe("/dashboard/system-logs");
    },
  );
});
