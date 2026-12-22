// Round-trip return schedule + Will Call request (QA-10/11).
const findById = jest.fn();
const findOneAndUpdate = jest.fn();
jest.mock("../../src/app/modules/booking/booking.model", () => ({
  Booking: {
    findById: (...a: any[]) => findById(...a),
    findOneAndUpdate: (...a: any[]) => findOneAndUpdate(...a),
    updateMany: jest.fn(),
  },
}));
jest.mock("../../src/app/modules/user", () => ({
  User: { findById: () => ({ select: () => ({ lean: async () => ({ firstName: "Ann", lastName: "Lee" }) }) }) },
}));
const notifyStaff = jest.fn();
jest.mock("../../src/helpers/notificationsHelper", () => ({ notifyStaff: (n: any) => notifyStaff(n) }));
jest.mock("../../src/shared/logger", () => ({ logger: { error: jest.fn() } }));

import { returnScheduleError } from "../../src/app/modules/booking/booking.roundTrip";
import { requestWillCallReturn } from "../../src/app/modules/booking/booking.willCall";

describe("returnScheduleError", () => {
  const base = { serviceDate: "2099-12-14", appointmentTime: "10:00 PM" };
  it("same day after the gap is fine", () => {
    expect(returnScheduleError({ ...base, appointmentTime: "8:00 PM", returnTime: "9:00 PM" })).toBeNull();
  });
  it("next morning is fine (crosses midnight)", () => {
    expect(returnScheduleError({ ...base, returnDate: "2099-12-15", returnTime: "8:00 AM" })).toBeNull();
  });
  it("8 AM the same day is before the 10 PM appointment", () => {
    expect(returnScheduleError({ ...base, returnTime: "8:00 AM" })).toMatch(/at least 30 minutes after/);
  });
  it("uses the Funding Source's minimum gap", () => {
    expect(
      returnScheduleError({ ...base, appointmentTime: "8:00 PM", returnTime: "9:00 PM", minGapMinutes: 90 }),
    ).toBe("Return pickup must be at least 90 minutes after the appointment time.");
    expect(
      returnScheduleError({ ...base, appointmentTime: "8:00 PM", returnTime: "9:00 PM", minGapMinutes: 120 }),
    ).toBe("Return pickup must be at least 2 hours after the appointment time.");
  });
  it("return date before the trip is refused; Will Call has no check", () => {
    expect(returnScheduleError({ ...base, returnDate: "2099-12-13", returnTime: "8:00 AM" })).toMatch(/can't be before/);
    expect(returnScheduleError({ ...base })).toBeNull();
  });
});

describe("requestWillCallReturn", () => {
  const ID = "64b7f0c2a1b2c3d4e5f6b001";
  const RIDER = "64b7f0c2a1b2c3d4e5f60001";
  const leg = (over: any = {}) => ({
    _id: ID,
    userId: RIDER,
    willCall: true,
    willCallStatus: "awaiting",
    bookingStatus: "confirmed",
    pickupAddress: "7201 Stafford Park Dr",
    toObject() { return { ...this }; },
    ...over,
  });
  const notifyMock = jest.requireMock("../../src/app/modules/notify").notify as jest.Mock;
  beforeEach(() => {
    notifyStaff.mockClear();
    notifyMock.mockClear();
    findOneAndUpdate.mockReset();
  });

  it("first request notifies dispatch with a link to the return leg", async () => {
    findById.mockResolvedValue(leg());
    findOneAndUpdate.mockResolvedValue(leg({ willCallStatus: "requested" }));
    await requestWillCallReturn({ id: RIDER, role: "USER" } as any, ID);
    expect(findOneAndUpdate.mock.calls[0][0]).toMatchObject({ willCallStatus: "awaiting" });
    // QA-14 one pipeline: Notification Management sends it (not notifyStaff too).
    expect(notifyMock).toHaveBeenCalledWith(
      "trip.will_call_requested",
      expect.objectContaining({ booking: expect.objectContaining({ _id: ID }) }),
    );
    expect(notifyStaff).not.toHaveBeenCalled();
  });

  it("a repeated request sends nothing new", async () => {
    findById.mockResolvedValue(leg({ willCallStatus: "requested" }));
    findOneAndUpdate.mockResolvedValue(null);
    await requestWillCallReturn({ id: RIDER, role: "USER" } as any, ID);
    expect(notifyStaff).not.toHaveBeenCalled();
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it("someone else's trip, or a trip that is not Will Call, is refused", async () => {
    findById.mockResolvedValue(leg());
    await expect(
      requestWillCallReturn({ id: "64b7f0c2a1b2c3d4e5f60009", role: "USER" } as any, ID),
    ).rejects.toMatchObject({ statusCode: 403 });
    findById.mockResolvedValue(leg({ willCall: false }));
    await expect(requestWillCallReturn({ id: RIDER, role: "USER" } as any, ID)).rejects.toMatchObject({
      statusCode: 400,
    });
  });
});
