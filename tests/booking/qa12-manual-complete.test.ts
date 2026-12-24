// QA 24 Dec 2026 #1: the fare rules of "Complete manually" on their own.
import { assertCanCompleteManually, fareOnManualComplete } from "../../src/app/modules/booking/booking.manualComplete";

const quote = { totalPrice: 47.38, passengerCoPay: 10, organizationContribution: 37.38, recordedAt: new Date() };

describe("fareOnManualComplete", () => {
  it("part of the co-pay already collected: the rest is said, never charged twice", () => {
    const r = fareOnManualComplete({ originalQuote: quote, passengerCoPay: 0, paymentStatus: "paid" }, 4);
    expect(r.fare.paymentStatus).toBe("pending");
    expect(r.warning).toContain("$4.00 was already collected");
    expect(r.warning).toContain("$6.00");
  });
  it("no co-pay in the quote: nothing owed", () => {
    const r = fareOnManualComplete({ originalQuote: { ...quote, passengerCoPay: 0, totalPrice: 37.38 } }, 0);
    expect(r.fare).toMatchObject({ totalPrice: 37.38, paymentStatus: "paid" });
  });
  it("no saved quote: a real fare is left alone, a $0 one is pointed out", () => {
    expect(fareOnManualComplete({ totalPrice: 20 }, 0)).toEqual({ fare: {} });
    expect(fareOnManualComplete({ totalPrice: 0 }, 0).warning).toMatch(/no saved original price/);
  });
});

it("today is allowed, tomorrow is not", () => {
  const trip = { _id: "64b7f0c2a1b2c3d4e5f6b001", driverId: "d" as any };
  expect(() => assertCanCompleteManually({ ...trip, serviceDate: "2026-12-24" }, {}, "2026-12-24")).not.toThrow();
  expect(() => assertCanCompleteManually({ ...trip, serviceDate: "2026-12-25" }, {}, "2026-12-24")).toThrow(/future date/);
});
