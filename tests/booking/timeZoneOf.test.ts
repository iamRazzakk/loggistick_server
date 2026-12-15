import { timeZoneOf, businessTimeZone } from "../../src/util/businessTime";

describe("timeZoneOf (Funding Source time zone)", () => {
  it("uses the Funding Source's zone when valid", () => {
    expect(timeZoneOf({ timezone: "America/Chicago" })).toBe("America/Chicago");
    expect(timeZoneOf({ timezone: " America/Denver " })).toBe("America/Denver");
  });
  it.each([undefined, null, {}, { timezone: "" }, { timezone: "Mars/Base" }])(
    "falls back to the server default for %j",
    (c) => {
      expect(timeZoneOf(c as any)).toBe(businessTimeZone());
    },
  );
});
