// QA-15 (item 34): one street number, one copy of each part.
import { normalizeAddressText } from "../../src/util/addressText";
import { BookingValidations } from "../../src/app/modules/booking/booking.validation";

it.each([
  ["400, 400 Southlake Blvd, Southlake, TX", "400 Southlake Blvd, Southlake, TX"],
  ["7201, 7201 Stafford Park Dr", "7201 Stafford Park Dr"],
  ["12B , 12B Main St", "12B Main St"],
  ["Main St, Main St, Richmond", "Main St, Richmond"],
  ["Kroger, 400 Southlake Blvd", "Kroger, 400 Southlake Blvd"],
  ["  1600  Amphitheatre Pkwy ,Mountain View ", "1600 Amphitheatre Pkwy, Mountain View"],
  ["400 Southlake Blvd, 400", "400 Southlake Blvd, 400"],
])("%j → %j", (input, expected) => {
  expect(normalizeAddressText(input)).toBe(expected);
});

it("a different number before the street stays (suite / unit)", () => {
  expect(normalizeAddressText("12, 400 Southlake Blvd")).toBe("12, 400 Southlake Blvd");
});

it("create and edit save the clean text", () => {
  const update = BookingValidations.updateBookingZodSchema.shape.body;
  expect(update.parse({ pickupAddress: "400, 400 Southlake Blvd" })).toMatchObject({
    pickupAddress: "400 Southlake Blvd",
  });
  // Zod 4: superRefine keeps the object schema (Zod 3 wrapped it in _def.schema).
  const body = BookingValidations.createBookingZodSchema.shape.body as any;
  const create = body.shape ? body : body._def.schema;
  expect(create.shape.dropOffAddress.parse("7201, 7201 Stafford Park Dr")).toBe("7201 Stafford Park Dr");
});
