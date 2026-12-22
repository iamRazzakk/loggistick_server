// QA 12/22 round 5 #13: a partial trip number ("EB4D") finds the trip on
// Pending Review exactly as it does on Ready to Assign and Trip History.
jest.mock("../src/app/modules/user", () => ({
  User: { find: () => ({ select: () => ({ limit: () => ({ lean: async () => [] }) }) }) },
}));

import {
  buildApprovedBookingFilter,
  buildPendingBookingFilter,
  buildTripHistoryFilter,
} from "../src/app/modules/booking/booking.query";

/** The trip-number `$or` clauses of a filter, as JSON (ids compared as text). */
const idClauses = (filter: Record<string, any>) =>
  JSON.stringify(filter.$or ?? null);

const builders = {
  pending: (t: string) => buildPendingBookingFilter(t),
  approved: (t: string) => buildApprovedBookingFilter(t),
  history: (t: string) => buildTripHistoryFilter({ searchTerm: t }),
};

describe("trip-number search is the same on every Bookings tab", () => {
  it.each(["EB4D", "eb4d", "4D", "#LOGISS-29EB4D", "LOGISS-29EB4D", "#29eb4d", "29EB4D"])(
    "Pending Review matches %s like Ready to Assign and Trip History",
    async (term) => {
      const pending = await builders.pending(term);
      const approved = await builders.approved(term);
      const history = await builders.history(term);
      expect(pending.$or).toBeDefined();
      expect(pending._id).toBeUndefined(); // not the "match nothing" filter
      expect(idClauses(pending)).toBe(idClauses(approved));
      expect(idClauses(pending)).toBe(idClauses(history));
    },
  );

  it("the partial term is matched anywhere in the last 6 of the id", async () => {
    const pending = await builders.pending("EB4D");
    const expr = (pending.$or as any[])[0].$expr.$regexMatch;
    expect(expr.regex).toBe("EB4D");
    expect(expr.options).toBe("i");
    expect(JSON.stringify(expr.input)).toContain("$substrCP");
  });

  it("a full 24-hex id still finds the trip", async () => {
    const id = "64b7f0c2a1b2c3d4e529eb4d";
    const pending = await builders.pending(id);
    expect(String((pending.$or as any[])[0]._id)).toBe(id);
  });

  it("a term that is neither a trip number nor a rider matches nothing", async () => {
    const pending = await builders.pending("zz-nope");
    expect(pending._id).toEqual({ $in: [] });
  });

  it("keeps the Pending Review state filter next to the search", async () => {
    const pending = await builders.pending("EB4D");
    expect(pending.$and).toBeDefined();
  });
});
