// Trip audit trail wording and channel (QA-07).
jest.mock("../../src/app/modules/booking/booking.model", () => ({ Booking: { updateMany: jest.fn() } }));
jest.mock("../../src/app/modules/user", () => ({ User: { findById: jest.fn() } }));
jest.mock("../../src/shared/logger", () => ({ logger: { error: jest.fn() } }));

import { channelForRole, describeUpdate } from "../../src/app/modules/booking/booking.audit";

describe("channelForRole", () => {
  it.each([
    ["USER", "customer_app"],
    ["DISPATCHER", "dispatcher_portal"],
    ["SUPER_ADMIN", "admin_dashboard"],
    ["DRIVER", "driver_app"],
    [undefined, "system"],
  ])("%s -> %s", (role, channel) => {
    expect(channelForRole(role as string | undefined)).toBe(channel);
  });
});

describe("describeUpdate", () => {
  it("approval", () => {
    expect(describeUpdate({ isApproved: "pending" }, { isApproved: "approved" }).action).toBe("approved");
  });
  it("first assignment names the driver", () => {
    expect(describeUpdate({}, { driverId: "d1" }, { driverName: "Ann Lee" })).toEqual({
      action: "assigned",
      summary: "Assigned to Ann Lee",
    });
  });
  it("reassign and unassign", () => {
    expect(describeUpdate({ driverId: "d1" }, { driverId: "d2" }).action).toBe("reassigned");
    expect(describeUpdate({ driverId: "d1" }, { driverId: null }).action).toBe("unassigned");
  });
  it("driver arrival vs dispatch confirm", () => {
    expect(describeUpdate({ bookingStatus: "in-progress" }, { bookingStatus: "confirmed" }, { isDriverArrival: true }).action).toBe("arrived");
    expect(describeUpdate({ bookingStatus: "assigned" }, { bookingStatus: "cancelled" })).toEqual({
      action: "status:cancelled",
      summary: "Status: Assigned → Cancelled",
    });
  });
  it("plain edit", () => {
    expect(describeUpdate({ tripNote: "a" }, { tripNote: "b" }).action).toBe("edited");
  });
});
