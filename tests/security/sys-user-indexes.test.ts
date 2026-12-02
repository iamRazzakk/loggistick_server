// System review, group 3: indexes the hot user/auth queries rely on.
// Loads the real schemas (no DB connection needed).
import { User } from "../../src/app/modules/user/user.model";
import { ResetToken } from "../../src/app/modules/resetToken";

const indexKeys = (schema: any) =>
  schema.indexes().map(([keys, options]: [Record<string, number>, any]) => ({ keys, options }));

describe("indexes", () => {
  it("users.fcmToken is indexed (login / PATCH fcm-token run updateMany on it)", () => {
    const idx = indexKeys(User.schema).find((i: any) => "fcmToken" in i.keys);
    expect(idx).toBeDefined();
    expect(idx.options).toMatchObject({ sparse: true });
  });

  it("users email lookup is indexed (unique)", () => {
    const email = (User.schema as any).path("email").options;
    expect(email.unique).toBe(true);
  });

  it("reset tokens: unique lookup index and TTL clean-up", () => {
    const idx = indexKeys(ResetToken.schema);
    expect(idx.find((i: any) => i.keys.token === 1)?.options).toMatchObject({ unique: true });
    expect(idx.find((i: any) => i.keys.expireAt === 1)?.options).toMatchObject({
      expireAfterSeconds: 0,
    });
  });

  it("keeps the approved-driver list index", () => {
    expect(
      indexKeys(User.schema).some(
        (i: any) =>
          i.keys.role === 1 &&
          i.keys.applicationStatus === 1 &&
          i.keys.isAdminVerifiedDriver === 1 &&
          i.keys.createdAt === -1,
      ),
    ).toBe(true);
  });
});
