import { USER_ROLES } from "../../src/enums/user";
import { presentQuoteForViewer } from "../../src/app/modules/booking/booking.presenter";
import type { TripQuote } from "../../src/app/modules/booking/pricing/tripQuote";

const quote = {
  passengerCoPay: 2,
  totalPrice: 42,
  fundingSourceCharge: 40,
  organizationContribution: 40,
  zone: "inside",
  legs: [
    { passengerCoPay: 1, fundingSourceCharge: 20 },
    { passengerCoPay: 1, fundingSourceCharge: 20 },
  ],
} as unknown as TripQuote;

describe("presentQuoteForViewer (QA-12 per-leg copay)", () => {
  it("gives the rider each leg's copay and nothing the funding source pays", () => {
    const out = presentQuoteForViewer(quote, USER_ROLES.USER) as Record<string, unknown>;
    expect(out).toEqual({ passengerCoPay: 2, price: 2, legCoPays: [1, 1], zone: "inside" });
    expect(JSON.stringify(out)).not.toContain("20");
  });

  it("one-way quote has one leg; a quote without legs gives an empty list", () => {
    const oneWay = { ...quote, legs: [quote.legs[0]] } as TripQuote;
    expect((presentQuoteForViewer(oneWay, USER_ROLES.USER) as { legCoPays: number[] }).legCoPays).toEqual([1]);
    const none = { ...quote, legs: undefined } as unknown as TripQuote;
    expect((presentQuoteForViewer(none, USER_ROLES.USER) as { legCoPays: number[] }).legCoPays).toEqual([]);
  });

  it("staff still get the full quote", () => {
    expect(presentQuoteForViewer(quote, USER_ROLES.DISPATCHER)).toBe(quote);
  });
});
