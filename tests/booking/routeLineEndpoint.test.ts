jest.mock("../../src/app/modules/booking/pricing/routeLine", () => ({
  getDrivingRouteLine: jest.fn(async (points: [number, number][]) => [
    points[0],
    [-77.7, 37.45],
    points[points.length - 1],
  ]),
}));

import { BookingController } from "../../src/app/modules/booking/booking.controller";
import { getDrivingRouteLine } from "../../src/app/modules/booking/pricing/routeLine";

const call = async (body: unknown) => {
  const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) };
  const next = jest.fn();
  await (BookingController.getRouteLine as any)({ body }, res, next);
  return { res, next };
};

describe("POST /booking/route-line (road line from the server key)", () => {
  it("returns Google's road line for valid points", async () => {
    const { res, next } = await call({
      points: [
        [-77.7367768, 37.404765],
        [-77.6063185, 37.5001108],
      ],
    });
    expect(next).not.toHaveBeenCalled();
    const sent = res.json.mock.calls[0][0];
    expect(sent.data).toHaveLength(3);
    expect(sent.data[1]).toEqual([-77.7, 37.45]);
  });

  it("refuses address numbers / bad input without calling Google", async () => {
    (getDrivingRouteLine as jest.Mock).mockClear();
    for (const body of [{ points: [[7201, 23234], [-77.6, 37.5]] }, { points: [[-77.6, 37.5]] }, {}]) {
      const { next } = await call(body);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    }
    expect(getDrivingRouteLine).not.toHaveBeenCalled();
  });
});
