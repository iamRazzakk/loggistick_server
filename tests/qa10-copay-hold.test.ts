// Co-pay hold: what captureCopayHold may and may not do with the rider's money.
const intents = { create: jest.fn(), capture: jest.fn(), retrieve: jest.fn(), cancel: jest.fn() };
jest.mock("../src/config/stripe", () => ({ __esModule: true, default: { paymentIntents: intents } }));
const finalize = jest.fn(async (..._a: any[]) => undefined);
jest.mock("../src/helpers/stripeCopay", () => ({
  COPAY_CHARGE: "passenger-copay",
  finalizePassengerCopay: (...a: any[]) => finalize(...a),
  getOrCreateStripeCustomer: jest.fn(async () => "cus_1"),
}));
const updateOne = jest.fn(async (..._a: any[]) => ({ modifiedCount: 1 }));
jest.mock("../src/app/modules/booking/booking.model", () => ({
  Booking: { updateOne: (...a: any[]) => updateOne(...a) },
}));
jest.mock("../src/app/modules/booking/booking.audit", () => ({ buildAuditEntry: jest.fn(), pushAudit: jest.fn() }));
jest.mock("../src/app/modules/user", () => ({ User: {} }));
jest.mock("../src/app/modules/serviceAndTariff", () => ({ County: {} }));
jest.mock("../src/app/modules/funding_sources", () => ({ isRiderFullyCovered: jest.fn() }));

import { captureCopayHold } from "../src/app/modules/booking/booking.copayHold";

const B = "64b7f0c2a1b2c3d4e5f6b001";
const hold = (over: any = {}) => ({ status: "held", intentId: "pi_1", amount: 5, attempt: 1, ...over }) as any;
const statuses = () => updateOne.mock.calls.map((c) => c[1].$set["copayHold.status"]);

it("captures exactly the co-pay and marks the trip paid first", async () => {
  intents.capture.mockResolvedValue({ id: "pi_1", status: "succeeded", amount_received: 300 });
  expect(await captureCopayHold(B, hold(), 3)).toBe("captured");
  expect(intents.capture.mock.calls[0][1]).toEqual({ amount_to_capture: 300 });
  expect(finalize).toHaveBeenCalledWith({ bookingId: B, txnNumber: "pi_1", amountPaid: 3 });
  expect(finalize.mock.invocationCallOrder[0]).toBeLessThan(updateOne.mock.invocationCallOrder[0]);
  expect(statuses()).toEqual(["captured"]);
});
it.each([undefined, null, hold({ status: "released" }), hold({ intentId: undefined })])("no usable hold: charge as usual", async (h) => {
  expect(await captureCopayHold(B, h, 5)).toBe("none");
  expect(intents.capture).not.toHaveBeenCalled();
});
it("a higher co-pay than the hold: the hold is released before charging", async () => {
  intents.cancel.mockResolvedValue({});
  intents.retrieve.mockResolvedValue({ status: "canceled" });
  expect(await captureCopayHold(B, hold(), 8)).toBe("none");
  expect(intents.cancel).toHaveBeenCalledWith("pi_1");
  expect(intents.capture).not.toHaveBeenCalled();
});
it("a lapsed hold: charge as usual", async () => {
  intents.capture.mockRejectedValue(new Error("expired"));
  intents.retrieve.mockResolvedValue({ id: "pi_1", status: "canceled" });
  expect(await captureCopayHold(B, hold(), 5)).toBe("none");
  expect(finalize).not.toHaveBeenCalled();
});
it("already captured (a lost answer): paid once, not again", async () => {
  intents.capture.mockRejectedValue(new Error("already captured"));
  intents.retrieve.mockResolvedValue({ id: "pi_1", status: "succeeded", amount_received: 500 });
  expect(await captureCopayHold(B, hold(), 5)).toBe("captured");
  expect(finalize).toHaveBeenCalledTimes(1);
});
it("Stripe unreachable: unknown, so the card is never charged as well", async () => {
  intents.capture.mockRejectedValue(new Error("network"));
  intents.retrieve.mockRejectedValue(new Error("network"));
  expect(await captureCopayHold(B, hold(), 5)).toBe("unknown");
  intents.cancel.mockRejectedValue(new Error("network"));
  expect(await captureCopayHold(B, hold(), 9)).toBe("unknown");
  expect(finalize).not.toHaveBeenCalled();
});
