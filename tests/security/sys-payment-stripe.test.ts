// GROUP 5 — Stripe webhook + co-pay helpers. Attack cases first, then fixes.

const VALID_ID = "507f1f77bcf86cd799439011";

// ---------- shared mocks ----------
const constructEvent = jest.fn();
const piRetrieve = jest.fn(async () => ({ payment_method: "pm_1" }));
const piCreate = jest.fn();
jest.mock("../../src/config/stripe", () => ({
  __esModule: true,
  default: {
    webhooks: { constructEvent: (...a: any[]) => constructEvent(...a) },
    paymentIntents: {
      retrieve: (...a: any[]) => (piRetrieve as any)(...a),
      create: (...a: any[]) => piCreate(...a),
    },
    paymentMethods: { update: jest.fn(async () => ({})), list: jest.fn() },
    customers: { update: jest.fn(async () => ({})) },
    checkout: { sessions: { create: jest.fn(async (p: any) => ({ id: "cs_1", ...p })) } },
  },
}));
jest.mock("../../src/config", () => ({
  __esModule: true,
  default: { stripe: { webhookSecret: "whsec", paymentSuccess: "s", paymentCancel: "c" } },
}));

const bookingFindOneAndUpdate = jest.fn();
const bookingUpdateOne = jest.fn(async () => ({}));
const bookingFindByIdAndUpdate = jest.fn(async () => ({}));
const bookingFindById = jest.fn();
jest.mock("../../src/app/modules/booking", () => ({
  Booking: {
    findOneAndUpdate: (...a: any[]) => bookingFindOneAndUpdate(...a),
    updateOne: (...a: any[]) => (bookingUpdateOne as any)(...a),
    findByIdAndUpdate: (...a: any[]) => (bookingFindByIdAndUpdate as any)(...a),
    findById: (...a: any[]) => bookingFindById(...a),
  },
  emitBookingStatus: jest.fn(),
  buildTripContext: jest.fn(async () => ({
    tripNo: "ABC123",
    date: "Dec 5",
    time: "10:30 AM",
    riderName: "Rider",
    driverName: "Driver",
    amount: "$5.00",
    reason: "",
  })),
  copayPaidCopy: jest.fn(() => ({ title: "Co-pay paid", body: "b" })),
}));
const paymentUpdateOne = jest.fn(async () => ({}));
jest.mock("../../src/app/modules/payment", () => ({
  Payment: { updateOne: (...a: any[]) => (paymentUpdateOne as any)(...a) },
}));
const userFind = jest.fn(() => ({ select: () => ({ lean: async () => [{ _id: "admin1" }] }) }));
const userFindOne = jest.fn(() => ({ select: () => ({ lean: async () => ({ _id: "admin1" }) }) }));
const userUpdateOne = jest.fn(async () => ({}));
jest.mock("../../src/app/modules/user", () => ({
  User: {
    find: (...a: any[]) => (userFind as any)(...a),
    findOne: (...a: any[]) => (userFindOne as any)(...a),
    updateOne: (...a: any[]) => (userUpdateOne as any)(...a),
  },
}));
const sendNotifications = jest.fn(async () => ({}));
const sendPushNotification = jest.fn(async () => undefined);
const notifyAllAdmins = jest.fn(async () => undefined);
jest.mock("../../src/helpers/notificationsHelper", () => ({
  sendNotifications: (...a: any[]) => (sendNotifications as any)(...a),
  sendPushNotification: (...a: any[]) => (sendPushNotification as any)(...a),
  emitToUsers: jest.fn(),
  notifyAllAdmins: (...a: any[]) => (notifyAllAdmins as any)(...a),
}));

import handleStripeWebhook from "../../src/helpers/handleStripeWebhook";
import * as copay from "../../src/helpers/stripeCopay";

const fakeRes = () => {
  const res: any = { code: 0 };
  res.sendStatus = (c: number) => ((res.code = c), res);
  return res;
};
const run = async (event: any) => {
  constructEvent.mockReturnValue(event);
  const res = fakeRes();
  await handleStripeWebhook({ headers: { "stripe-signature": "sig" }, body: "{}" } as any, res);
  return res.code;
};
const bookingDoc = (over: any = {}) => ({
  _id: VALID_ID,
  userId: "u1",
  driverId: "d1",
  passengerCoPay: 12.5,
  bookingStatus: "trip-started",
  toObject() {
    return this;
  },
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  bookingFindOneAndUpdate.mockReset();
  bookingFindById.mockReset();
});

describe("Stripe webhook", () => {
  it("rejects a bad signature with 400", async () => {
    constructEvent.mockImplementation(() => {
      throw new Error("bad sig");
    });
    const res = fakeRes();
    await handleStripeWebhook({ headers: {}, body: "{}" } as any, res);
    expect(res.code).toBe(400);
    constructEvent.mockReset();
  });

  it("returns 500 when processing fails, so Stripe retries (no lost payment)", async () => {
    bookingFindOneAndUpdate.mockRejectedValue(new Error("db down"));
    const code = await run({
      type: "payment_intent.succeeded",
      data: { object: { id: "pi_1", metadata: { charge: "passenger-copay", bookingId: VALID_ID } } },
    });
    expect(code).toBe(500);
  });

  it("ignores (200, no DB call) a non-ObjectId bookingId instead of retrying forever", async () => {
    const code = await run({
      type: "payment_intent.succeeded",
      data: { object: { id: "pi_1", metadata: { charge: "passenger-copay", bookingId: "{\"$ne\":null}" } } },
    });
    expect(code).toBe(200);
    expect(bookingFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("a late async_payment_failed can't flip a paid booking back to failed", async () => {
    await run({
      type: "checkout.session.async_payment_failed",
      data: { object: { metadata: { bookingId: VALID_ID } } },
    });
    expect(bookingFindByIdAndUpdate).not.toHaveBeenCalled();
    expect(bookingUpdateOne).toHaveBeenCalledWith(
      { _id: VALID_ID, paymentStatus: { $ne: "paid" } },
      expect.objectContaining({ $set: { paymentStatus: "failed" } }),
    );
  });

  it("records the amount Stripe actually collected (amount_total), not the booking's value", async () => {
    bookingFindOneAndUpdate.mockResolvedValue(bookingDoc());
    await run({
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_1",
          mode: "payment",
          payment_status: "paid",
          payment_intent: "pi_9",
          amount_total: 1000,
          customer: "cus_1",
          metadata: { bookingId: VALID_ID, userId: "u1" },
        },
      },
    });
    const upsert = (paymentUpdateOne.mock.calls as any[][]).find((c) => c[1].$setOnInsert)![1].$setOnInsert;
    expect(upsert.price).toBe(10);
    expect(upsert.txnNumber).toBe("pi_9");
  });
});

describe("finalizePassengerCopay", () => {
  it("replayed event: booking already paid -> no second notification", async () => {
    bookingFindOneAndUpdate.mockResolvedValue(null);
    bookingFindById.mockReturnValue({ lean: async () => bookingDoc({ paymentStatus: "paid" }) });
    await copay.finalizePassengerCopay({ bookingId: VALID_ID, txnNumber: "pi_1" });
    expect(sendNotifications).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it("retry after a crash between 'paid' and the Payment insert still writes the Payment row", async () => {
    bookingFindOneAndUpdate.mockResolvedValue(null);
    bookingFindById.mockReturnValue({ lean: async () => bookingDoc({ paymentStatus: "paid" }) });
    await copay.finalizePassengerCopay({ bookingId: VALID_ID, txnNumber: "pi_1" });
    expect(paymentUpdateOne).toHaveBeenCalledWith(
      { bookingId: VALID_ID },
      expect.objectContaining({ $setOnInsert: expect.objectContaining({ txnNumber: "pi_1" }) }),
      { upsert: true },
    );
  });

  it("invalid bookingId -> no DB call", async () => {
    await expect(
      copay.finalizePassengerCopay({ bookingId: "nope", txnNumber: "pi_1" }),
    ).resolves.toBeNull();
    expect(bookingFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("tells the admins once, in one plain sentence, that the payment was received", async () => {
    notifyAllAdmins.mockClear();
    bookingFindOneAndUpdate.mockResolvedValue(bookingDoc());
    bookingFindById.mockReturnValue({ select: () => ({ lean: async () => bookingDoc() }) });
    await copay.finalizePassengerCopay({ bookingId: VALID_ID, txnNumber: "pi_1", amountPaid: 5 });
    expect(notifyAllAdmins).toHaveBeenCalledTimes(1);
    const notice = (notifyAllAdmins.mock.calls[0] as any[])[0];
    expect(notice).toMatchObject({
      text: "Payment of $5.00 received from Rider for trip #ABC123 (driver: Driver).",
      referenceId: VALID_ID,
      data: { kind: "payment-paid", bookingId: VALID_ID, txnNumber: "pi_1" },
    });
    expect(notice.description).toBeUndefined();
  });

  it("tells the admins when a saved-card charge is declined", async () => {
    notifyAllAdmins.mockClear();
    bookingFindById.mockReturnValue({ select: () => ({ lean: async () => bookingDoc() }) });
    const RealStripe = jest.requireActual("stripe");
    piCreate.mockRejectedValueOnce(
      new RealStripe.errors.StripeCardError({ code: "card_declined", type: "card_error", message: "declined" }),
    );
    await copay.chargeSavedCard({
      bookingId: VALID_ID, amount: 5, customerId: "cus_1", paymentMethodId: "pm_1", userId: "u1",
    });
    const notice = (notifyAllAdmins.mock.calls[0] as any[] | undefined)?.[0];
    expect(notice?.text).toBe(
      "Payment of $5.00 from Rider for trip #ABC123 (driver: Driver) failed: the card was declined.",
    );
    expect(notice?.data?.kind).toBe("payment-failed");
  });
});

describe("chargeSavedCard / checkout amount", () => {
  const base = { bookingId: VALID_ID, customerId: "cus_1", paymentMethodId: "pm_2", userId: "u1" };

  it.each([NaN, 0, -5, Infinity, 0.2])("never sends a bad amount (%p) to Stripe", async (amount) => {
    await expect(copay.chargeSavedCard({ ...base, amount })).resolves.toBeNull();
    expect(piCreate).not.toHaveBeenCalled();
  });

  it("idempotency key includes card + amount (a new card can retry after a decline)", async () => {
    piCreate.mockResolvedValue({ id: "pi_x", status: "requires_action" });
    await copay.chargeSavedCard({ ...base, amount: 12.5 });
    expect(piCreate.mock.calls[0][1]).toEqual({ idempotencyKey: `copay-${VALID_ID}-pm_2-1250` });
  });

  it("checkout session refuses a bad amount", async () => {
    await expect(
      copay.createCopayCheckoutSession({ bookingId: VALID_ID, amount: NaN, customerId: "c", userId: "u" }),
    ).rejects.toThrow(/amount/i);
  });
});
