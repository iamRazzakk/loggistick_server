// QA-13 (client register 2026-12-14): driver documents by category — pure rules.
import {
  categoryKeyOf,
  daysUntil,
  dueReminder,
  formatUsDate,
  normalizeReminderDays,
  parseDocumentDate,
  submissionBlockers,
  unmetRequirements,
  uploadBlockReason,
  validateUpload,
} from "../../src/app/modules/driverDocuments/driverDocuments.logic";
import { DEFAULT_CATEGORIES } from "../../src/app/modules/driverDocuments/driverDocuments.constants";

const NOW = Date.UTC(2026, 11, 15, 15, 0); // 12/15/2026
const license = { ...DEFAULT_CATEGORIES.find((c) => c.key === "drivers_license")! };
const mvr = { ...DEFAULT_CATEGORIES.find((c) => c.key === "mvr")! };
const cpr = { ...DEFAULT_CATEGORIES.find((c) => c.key === "cpr_first_aid")! };
const other = { ...DEFAULT_CATEGORIES.find((c) => c.key === "other")! };

const licenseInput = (over: any = {}) => ({
  files: [
    { side: "front" as const, originalname: "front.jpg" },
    { side: "back" as const, originalname: "back.png" },
  ],
  expirationDate: "03/07/2028",
  licenseNumber: "T1234567",
  issuingState: "VA",
  licenseClass: "c",
  ...over,
});

describe("dates are MM/DD/YYYY", () => {
  it("formats and parses the client's format", () => {
    expect(formatUsDate(new Date(Date.UTC(2026, 2, 7)))).toBe("03/07/2026");
    expect(parseDocumentDate("03/07/2026")?.toISOString()).toBe("2026-03-07T00:00:00.000Z");
    expect(parseDocumentDate("2026-03-07")?.toISOString()).toBe("2026-03-07T00:00:00.000Z");
  });
  it("rejects impossible dates and DD/MM confusion", () => {
    expect(parseDocumentDate("31/12/2026")).toBeNull();
    expect(parseDocumentDate("02/30/2026")).toBeNull();
    expect(parseDocumentDate("soon")).toBeNull();
  });
  it("counts days to the expiration day", () => {
    expect(daysUntil(new Date(Date.UTC(2026, 11, 15)), NOW)).toBe(0);
    expect(daysUntil(new Date(Date.UTC(2026, 11, 14)), NOW)).toBe(-1);
    expect(daysUntil(new Date(Date.UTC(2027, 0, 14)), NOW)).toBe(30);
  });
});

describe("license upload", () => {
  it("accepts front + back with number, state, class and expiry", () => {
    const { errors, value } = validateUpload(license, licenseInput(), NOW);
    expect(errors).toEqual([]);
    expect(value).toMatchObject({ licenseNumber: "T1234567", issuingState: "VA", licenseClass: "C" });
    expect(formatUsDate(value.expirationDate)).toBe("03/07/2028");
  });
  it("blocks a missing back side (and names it)", () => {
    const { errors } = validateUpload(license, licenseInput({ files: [{ side: "front", originalname: "f.jpg" }] }), NOW);
    expect(errors).toContain("Driver's License: the back side is required");
  });
  it("blocks a missing front side", () => {
    const { errors } = validateUpload(license, licenseInput({ files: [{ side: "back", originalname: "b.jpg" }] }), NOW);
    expect(errors).toContain("Driver's License: the front side is required");
  });
  it("lists every missing field at once", () => {
    const { errors } = validateUpload(
      license,
      licenseInput({ licenseNumber: "", issuingState: " ", licenseClass: "", expirationDate: "" }),
      NOW,
    );
    expect(errors).toEqual(
      expect.arrayContaining([
        "License number is required",
        "Issuing state is required",
        "License class is required",
        "Driver's License: the expiration date is required",
      ]),
    );
  });
  it("refuses an already expired license and a bad class", () => {
    expect(validateUpload(license, licenseInput({ expirationDate: "12/14/2026" }), NOW).errors).toContain(
      "Driver's License: this document has already expired",
    );
    expect(validateUpload(license, licenseInput({ licenseClass: "Z" }), NOW).errors[0]).toMatch(/License class must be/);
  });
});

describe("other categories", () => {
  it("single-file categories take exactly one file of an allowed type", () => {
    expect(validateUpload(mvr, { files: [{ side: "file", originalname: "mvr.pdf" }], expirationDate: "01/01/2027" }, NOW).errors).toEqual([]);
    expect(validateUpload(mvr, { files: [], expirationDate: "01/01/2027" }, NOW).errors).toContain(
      "Motor Vehicle Record (MVR): upload one file",
    );
    expect(
      validateUpload({ ...mvr, fileKinds: ["pdf"] }, { files: [{ side: "file", originalname: "x.png" }], expirationDate: "01/01/2027" }, NOW)
        .errors[0],
    ).toMatch(/allowed file types are \.pdf/);
  });
  it("an expiry date is optional where the category does not expire", () => {
    expect(validateUpload(other, { files: [{ side: "file", originalname: "a.pdf" }] }, NOW).errors).toEqual([]);
  });
});

describe("re-upload rules", () => {
  const approved = (over: any = {}) => ({ categoryKey: "mvr", status: "approved" as const, expirationDate: new Date(Date.UTC(2028, 0, 1)), ...over });
  it("an approved, valid document is replaced only after staff ask", () => {
    expect(uploadBlockReason(mvr, [approved()], [30, 14, 7], NOW)).toMatch(/Staff must request a replacement/);
    expect(uploadBlockReason(mvr, [approved({ status: "replacement_requested" })], [30], NOW)).toBeNull();
    expect(uploadBlockReason(mvr, [approved({ status: "rejected" })], [30], NOW)).toBeNull();
  });
  it("a driver can renew within the reminder window", () => {
    expect(uploadBlockReason(mvr, [approved({ expirationDate: new Date(Date.UTC(2027, 0, 10)) })], [30, 14, 7], NOW)).toBeNull();
  });
  it("multiple certifications can be added", () => {
    expect(uploadBlockReason(cpr, [approved({ categoryKey: "cpr_first_aid" })], [30], NOW)).toBeNull();
  });
  it("a removed category takes no new uploads", () => {
    expect(uploadBlockReason({ ...cpr, archived: true }, [], [30], NOW)).toMatch(/no longer collected/);
  });
});

describe("what blocks the application", () => {
  const cats = [license, { ...mvr, required: true }, cpr];
  it("lists each required category with its problem", () => {
    const unmet = unmetRequirements(
      cats,
      [
        { categoryKey: "drivers_license", status: "approved", expirationDate: new Date(Date.UTC(2026, 0, 1)) },
        { categoryKey: "mvr", status: "pending" },
      ],
      NOW,
    );
    expect(unmet).toEqual([
      { key: "drivers_license", name: "Driver's License", problem: "expired" },
      { key: "mvr", name: "Motor Vehicle Record (MVR)", problem: "waiting_review" },
    ]);
  });
  it("is clear once every required document is approved and valid", () => {
    expect(
      unmetRequirements(
        cats,
        [
          { categoryKey: "drivers_license", status: "approved", expirationDate: new Date(Date.UTC(2028, 0, 1)) },
          { categoryKey: "mvr", status: "approved", expirationDate: new Date(Date.UTC(2028, 0, 1)) },
        ],
        NOW,
      ),
    ).toEqual([]);
  });
  it("ignores replaced documents and removed categories", () => {
    const unmet = unmetRequirements(
      [license, { ...mvr, required: true, archived: true }],
      [{ categoryKey: "drivers_license", status: "approved", superseded: true }],
      NOW,
    );
    expect(unmet).toEqual([{ key: "drivers_license", name: "Driver's License", problem: "missing" }]);
  });
  it("submission is blocked only by nothing / rejected uploads (pending is fine)", () => {
    expect(submissionBlockers(cats, [{ categoryKey: "drivers_license", status: "pending" }]).map((r) => r.key)).toEqual(["mvr"]);
  });
});

describe("expiry reminders", () => {
  const doc = (days: number, sent: string[] = []) => ({
    categoryKey: "mvr",
    status: "approved" as const,
    expirationDate: new Date(Date.UTC(2026, 11, 15) + days * 86400000),
    remindersSent: sent,
  });
  it("sends 30, 14, 7 and expired once each", () => {
    expect(dueReminder(doc(40), [30, 14, 7], NOW)).toBeNull();
    expect(dueReminder(doc(30), [30, 14, 7], NOW)).toMatchObject({ key: "30", mark: ["30"] });
    expect(dueReminder(doc(20, ["30"]), [30, 14, 7], NOW)).toBeNull();
    expect(dueReminder(doc(14, ["30"]), [30, 14, 7], NOW)?.key).toBe("14");
    expect(dueReminder(doc(-1, ["30", "14", "7"]), [30, 14, 7], NOW)?.key).toBe("expired");
    expect(dueReminder(doc(-5, ["expired"]), [30, 14, 7], NOW)).toBeNull();
  });
  it("a late first run sends only the most urgent one", () => {
    expect(dueReminder(doc(5), [30, 14, 7], NOW)).toMatchObject({ key: "7", mark: ["7", "14", "30"] });
  });
  it("only approved, current documents", () => {
    expect(dueReminder({ ...doc(5), status: "pending" }, [30], NOW)).toBeNull();
    expect(dueReminder({ ...doc(5), superseded: true }, [30], NOW)).toBeNull();
  });
  it("reminder days are configurable", () => {
    expect(normalizeReminderDays("7, 30,14")).toEqual([30, 14, 7]);
    expect(normalizeReminderDays([60, 0])).toBeNull();
    expect(normalizeReminderDays("x")).toBeNull();
  });
});

it("category keys come from names", () => {
  expect(categoryKeyOf("Wheelchair Securement Training!")).toBe("wheelchair_securement_training");
});
