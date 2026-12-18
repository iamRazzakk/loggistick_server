// Mongoose 9: pre("save") hooks no longer get next(). The user hook must still
// hash a new password and refuse a duplicate email. Runs the real hook with
// User.findOne stubbed (no DB connection).
import bcrypt from "bcrypt";
import { User } from "../../src/app/modules/user/user.model";

const runPreSave = (doc: any) => (User.schema as any).s.hooks.execPre("save", doc, [{}]);

describe("user pre-save hook (mongoose 9)", () => {
  afterEach(() => jest.restoreAllMocks());

  it("hashes a new password", async () => {
    jest.spyOn(User, "findOne").mockResolvedValue(null as any);
    const user = new User({ email: "rakib.tester+hook@example.com", password: "Secret-123" });
    await runPreSave(user);
    expect(user.password).not.toBe("Secret-123");
    await expect(bcrypt.compare("Secret-123", user.password!)).resolves.toBe(true);
  });

  it("refuses an email another account has", async () => {
    jest.spyOn(User, "findOne").mockResolvedValue({ _id: "other" } as any);
    const user = new User({ email: "taken@example.com", password: "Secret-123" });
    await expect(runPreSave(user)).rejects.toThrow("Email already exist!");
  });

  it("doesn't hash again when the password didn't change", async () => {
    const findOne = jest.spyOn(User, "findOne").mockResolvedValue(null as any);
    const user = User.hydrate({ _id: "64b000000000000000000001", email: "a@example.com", password: "$2b$hash" });
    await runPreSave(user);
    expect(user.password).toBe("$2b$hash");
    expect(findOne).not.toHaveBeenCalled();
  });
});
