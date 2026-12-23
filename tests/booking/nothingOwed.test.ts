// Client 23 Dec 2026 (item 2): a $0 trip reads "Nothing Owed", never "Paid".
jest.mock("../../src/app/modules/booking/booking.model", () => ({ Booking: { updateMany: jest.fn() } }));
jest.mock("../../src/app/modules/user", () => ({ User: { findById: jest.fn() } }));
jest.mock("../../src/shared/logger", () => ({ logger: { error: jest.fn() } }));

import {
  isNothingOwed,
  paymentLabelOf,
} from "../../src/app/modules/booking/pricing/paymentLabel";
import { fareAfterChargeOutcome } from "../../src/app/modules/booking/pricing/fareAdjustments";
import { describeUpdate, toAuditChanges } from "../../src/app/modules/booking/booking.audit";
import { tripHistoryTable } from "../../src/app/modules/booking/booking.export";
import { withBookingFields } from "../../src/app/modules/booking/booking.presenter";

describe("paymentLabelOf", () => {
  it.each([
    [{ paymentStatus: "paid", passengerCoPay: 0 }, "Nothing Owed"],
    [{ paymentStatus: "paid" }, "Nothing Owed"],
    [{ paymentStatus: "paid", passengerCoPay: 12.5 }, "Paid"],
    [{ paymentStatus: "paid", price: 4 }, "Paid"],
    [{ paymentStatus: "pending", passengerCoPay: 0 }, "Pending"],
    [{ paymentStatus: "pending", passengerCoPay: 5 }, "Pending"],
    [{ paymentStatus: "failed", passengerCoPay: 5 }, "Failed"],
    [{}, ""],
  ])("%j -> %s", (booking, label) => {
    expect(paymentLabelOf(booking)).toBe(label);
  });

  it("a $0 cancel outcome is stored paid but reads Nothing Owed", () => {
    const fare = fareAfterChargeOutcome(30, 0, "funding_source_only");
    expect(fare.paymentStatus).toBe("paid"); // stored value unchanged
    expect(isNothingOwed(fare)).toBe(true);
    expect(paymentLabelOf(fare)).toBe("Nothing Owed");
  });
});

describe("audit text", () => {
  it("pending -> nothing owed for a $0 trip", () => {
    const before = { paymentStatus: "pending", passengerCoPay: 5 };
    const after = { paymentStatus: "paid", passengerCoPay: 0 };
    expect(describeUpdate(before, after).summary).toBe("Payment: pending → nothing owed");
    expect(
      toAuditChanges([{ field: "paymentStatus", before: "pending", after: "paid" }], before, after),
    ).toEqual([{ field: "paymentStatus", from: "pending", to: "nothing owed" }]);
  });

  it("a collected co-pay still reads paid", () => {
    const before = { paymentStatus: "pending", passengerCoPay: 5 };
    const after = { paymentStatus: "paid", passengerCoPay: 5 };
    expect(describeUpdate(before, after).summary).toBe("Payment: pending → paid");
  });

  it("other fields pass through unchanged", () => {
    expect(
      toAuditChanges([{ field: "bookingStatus", before: "assigned", after: "cancelled" }], {}, {}),
    ).toEqual([{ field: "bookingStatus", from: "assigned", to: "cancelled" }]);
  });
});

describe("Trip History export", () => {
  it("Payment Status column says Nothing Owed / Paid / Pending", () => {
    const table = tripHistoryTable(
      [
        { _id: "a".repeat(24), paymentStatus: "paid", passengerCoPay: 0 },
        { _id: "b".repeat(24), paymentStatus: "paid", passengerCoPay: 7 },
        { _id: "c".repeat(24), paymentStatus: "pending", passengerCoPay: 7 },
      ],
      "SUPER_ADMIN",
      ["paymentStatus"],
    );
    expect(table.rows.map((r) => r.paymentStatus)).toEqual(["Nothing Owed", "Paid", "Pending"]);
  });
});

describe("presenter", () => {
  it("adds paymentLabel next to the stored paymentStatus", () => {
    const out = withBookingFields({ _id: "d".repeat(24), paymentStatus: "paid", passengerCoPay: 0 }) as Record<string, unknown>;
    expect(out.paymentStatus).toBe("paid");
    expect(out.paymentLabel).toBe("Nothing Owed");
  });

  it("leaves paymentLabel out when the response has no paymentStatus", () => {
    const out = withBookingFields({ _id: "e".repeat(24) }) as Record<string, unknown>;
    expect("paymentLabel" in out).toBe(false);
  });
});
