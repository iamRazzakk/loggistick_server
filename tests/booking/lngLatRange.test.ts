import { isLngLat } from "../../src/app/modules/booking/pricing/tripDistance";
import { BookingValidations } from "../../src/app/modules/booking/booking.validation";

describe("booking points must be real [longitude, latitude]", () => {
  it("accepts a Virginia point", () => {
    expect(isLngLat([-77.7367768, 37.404765])).toBe(true);
  });

  it("refuses numbers taken from address text", () => {
    // "7201 Stafford Park Dr, VA 23234" read as a point
    expect(isLngLat([7201, 23234])).toBe(false);
    // latitude out of range
    expect(isLngLat([37.4, -177.7])).toBe(false);
  });

  it("update refuses an out-of-range pickup with a clear message", () => {
    const result = BookingValidations.updateBookingZodSchema.safeParse({
      body: { pickupLocation: [7201, 23234] },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0].message).toMatch(/longitude, latitude/);
    }
  });

  it("update keeps a valid pickup", () => {
    const result = BookingValidations.updateBookingZodSchema.safeParse({
      body: { pickupLocation: [-77.7367768, 37.404765] },
    });
    expect(result.success).toBe(true);
  });
});
