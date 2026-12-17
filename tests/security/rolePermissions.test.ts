// QA-17: action permissions (view / create / edit / delete / export) and the
// booking actions approve / assign / cancel / override.
const allowed = new Set<string>();
jest.mock("../../src/helpers/dispatcherRouteCache", () => ({
  getDispatcherAllowedSet: jest.fn(async () => allowed),
}));

import {
  hasPermission,
  isValidPermission,
  pagesOfPermissions,
  splitPermission,
} from "../../src/util/permissionRouteList";
import checkDispatcherRoute, {
  requireDispatcherAction,
} from "../../src/app/middlewares/checkDispatcherRoute";
import { bookingActionsFor, checkBookingUpdate } from "../../src/app/modules/booking/booking.permissions";
import { assertCanGrant } from "../../src/helpers/permissionGrant";
import { ROLE_TEMPLATES } from "../../src/app/modules/role/role.defaults";

beforeEach(() => allowed.clear());

const run = async (mw: any, method: string, body: any = {}, role = "DISPATCHER") => {
  const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) };
  const next = jest.fn();
  await mw({ method, body, user: { id: "d1", role } } as any, res, next);
  return { passed: next.mock.calls.length === 1 && next.mock.calls[0].length === 0, res };
};

describe("permission strings", () => {
  it("splits page and action, including pages with a colon", () => {
    expect(splitPermission("/bookings:create")).toEqual(["/bookings", "create"]);
    expect(splitPermission("/fleet/:id")).toEqual(["/fleet/:id", null]);
    expect(splitPermission("/fleet/:id:edit")).toEqual(["/fleet/:id", "edit"]);
    expect(splitPermission("/bookings:approve")).toEqual(["/bookings", "approve"]);
  });

  it("accepts only known pages and actions", () => {
    expect(isValidPermission("/bookings:export")).toBe(true);
    expect(isValidPermission("/bookings:approve")).toBe(true);
    expect(isValidPermission("/riders:approve")).toBe(false);
    expect(isValidPermission("/nope:view")).toBe(false);
    expect(isValidPermission("/bookings:fly")).toBe(false);
  });

  it("a bare page (old page tick) allows every action on it", () => {
    const set = new Set(["/bookings"]);
    expect(hasPermission(set, "/bookings", "delete")).toBe(true);
    expect(hasPermission(set, "/bookings", "approve")).toBe(true);
    expect(hasPermission(set, "/riders", "view")).toBe(false);
  });

  it("action permissions allow only that action", () => {
    const set = new Set(["/reports:view", "/reports:export"]);
    expect(hasPermission(set, "/reports", "view")).toBe(true);
    expect(hasPermission(set, "/reports", "export")).toBe(true);
    expect(hasPermission(set, "/reports", "edit")).toBe(false);
  });

  it("any access to Profile or Notifications covers the user's own actions", () => {
    const set = new Set(["/notifications:view"]);
    expect(hasPermission(set, "/notifications", "edit")).toBe(true);
  });

  it("lists the pages a user can open", () => {
    expect(pagesOfPermissions(["/reports:view", "/reports:export", "/fleet/:id:edit"]).sort()).toEqual(
      ["/fleet/:id", "/reports"],
    );
  });

  it("every default template uses valid permissions only", () => {
    for (const t of ROLE_TEMPLATES) {
      expect(t.permissions.filter((p) => !isValidPermission(p))).toEqual([]);
    }
  });
});

describe("page guard follows the HTTP method", () => {
  it("view-only: GET passes, POST / PATCH / DELETE are refused", async () => {
    allowed.add("/fleet:view");
    const mw = checkDispatcherRoute("/fleet");
    expect((await run(mw, "GET")).passed).toBe(true);
    for (const m of ["POST", "PATCH", "DELETE"]) {
      const { passed, res } = await run(mw, m);
      expect(passed).toBe(false);
      expect(res.status).toHaveBeenCalledWith(403);
    }
  });

  it("export needs its own permission", async () => {
    allowed.add("/transactions:view");
    const mw = requireDispatcherAction("export", "/transactions");
    expect((await run(mw, "GET")).passed).toBe(false);
    allowed.add("/transactions:export");
    expect((await run(mw, "GET")).passed).toBe(true);
  });

  it("Super Admin is not checked", async () => {
    expect((await run(checkDispatcherRoute("/push"), "POST", {}, "SUPER_ADMIN")).passed).toBe(true);
  });
});

describe("booking actions", () => {
  it("reads approve / assign / cancel / override from the body", () => {
    expect(bookingActionsFor({ isApproved: "approved", bookingStatus: "confirmed" }, "edit")).toEqual([
      "approve",
    ]);
    expect(bookingActionsFor({ driverId: "x", bookingStatus: "assigned" }, "edit")).toEqual(["assign"]);
    expect(bookingActionsFor({ bookingStatus: "cancelled", cancellationReason: "r" }, "edit")).toEqual([
      "cancel",
    ]);
    expect(bookingActionsFor({ pickupTime: "09:00" }, "edit")).toEqual(["edit"]);
    expect(bookingActionsFor({ pickupTime: "09:00", driverId: "x" }, "edit").sort()).toEqual([
      "assign",
      "edit",
    ]);
    expect(bookingActionsFor({ adminOverride: true }, "create").sort()).toEqual(["create", "override"]);
  });

  it("an approver without edit can approve but not change the trip", async () => {
    allowed.add("/bookings:view");
    allowed.add("/bookings:approve");
    expect(
      (await run(checkBookingUpdate, "PATCH", { isApproved: "approved", bookingStatus: "confirmed" }))
        .passed,
    ).toBe(true);
    expect((await run(checkBookingUpdate, "PATCH", { pickupTime: "09:00" })).passed).toBe(false);
    expect((await run(checkBookingUpdate, "PATCH", { driverId: "x" })).passed).toBe(false);
  });

  it("the old page tick still allows everything on bookings", async () => {
    allowed.add("/bookings");
    expect(
      (await run(checkBookingUpdate, "PATCH", { driverId: "x", bookingStatus: "cancelled" })).passed,
    ).toBe(true);
  });
});

describe("no privilege escalation", () => {
  it("a dispatcher can grant only what they have", async () => {
    allowed.add("/reports:view");
    allowed.add("/staff");
    await expect(
      assertCanGrant({ id: "d1", role: "DISPATCHER" } as any, ["/reports:view"]),
    ).resolves.toBeUndefined();
    await expect(
      assertCanGrant({ id: "d1", role: "DISPATCHER" } as any, ["/reports:export"]),
    ).rejects.toThrow("/reports:export");
    // Holding some actions on a page is not the whole page.
    await expect(
      assertCanGrant({ id: "d1", role: "DISPATCHER" } as any, ["/reports"]),
    ).rejects.toThrow("/reports");
  });

  it("Super Admin may grant anything", async () => {
    await expect(
      assertCanGrant({ id: "a1", role: "SUPER_ADMIN" } as any, ["/staff", "/bookings:override"]),
    ).resolves.toBeUndefined();
  });
});
