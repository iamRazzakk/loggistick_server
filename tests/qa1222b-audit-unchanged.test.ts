// QA 12/22 F: the audit trail showed "Trip note: — → —" when the note did not
// change (missing before, "" after). Unchanged or empty-to-empty fields are
// not change lines.
jest.mock("../src/app/modules/systemLog/systemLog.model", () => ({ SystemLog: {} }));
jest.mock("../src/app/modules/user", () => ({ User: {} }));

import { collectSystemLogChanges } from "../src/app/modules/systemLog/systemLog.service";
import { AUDITED_FIELDS } from "../src/app/modules/booking/booking.audit";

const audit = (before: Record<string, unknown>, after: Record<string, unknown>) =>
  collectSystemLogChanges(before, after, [...AUDITED_FIELDS]);

describe("audit change lines", () => {
  it("note missing before and empty after: no 'Trip note' line", () => {
    expect(audit({ pickupTime: "10:00 AM" }, { pickupTime: "10:00 AM", tripNote: "" })).toEqual([]);
  });

  it.each([
    [undefined, ""],
    [null, ""],
    ["", null],
    ["", "   "],
    [undefined, null],
    ["Ring the bell", "Ring the bell"],
    ["Ring the bell", " Ring the bell "],
  ])("tripNote %p -> %p is not a change", (from, to) => {
    expect(audit({ tripNote: from }, { tripNote: to })).toEqual([]);
  });

  it("empty lists (mobility) are the same as missing", () => {
    expect(audit({}, { mobilityRequirements: [] })).toEqual([]);
  });

  it("a real note change is still listed, other fields untouched", () => {
    expect(
      audit(
        { tripNote: "", pickupTime: "10:00 AM", internalPrivateNote: "x" },
        { tripNote: "Ring the bell", pickupTime: "10:30 AM", internalPrivateNote: "x" },
      ),
    ).toEqual([
      { field: "pickupTime", before: "10:00 AM", after: "10:30 AM" },
      { field: "tripNote", before: "", after: "Ring the bell" },
    ]);
  });

  it("clearing a note is still listed", () => {
    expect(audit({ tripNote: "Ring the bell" }, { tripNote: "" })).toEqual([
      { field: "tripNote", before: "Ring the bell", after: "" },
    ]);
  });
});
