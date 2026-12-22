// Zod 4: `required_error` is gone (requiredError() keeps the text) and ZodError
// has no `.errors`. A bad request must still be a 400 with the field messages,
// not a 500.
import { z } from "zod";
import validateRequest from "../../src/app/middlewares/validateRequest";
import globalErrorHandler from "../../src/app/middlewares/globalErrorHandler";
import { AuthValidation } from "../../src/app/modules/auth/auth.validation";
import { requiredError } from "../../src/shared/zodRequired";

const runValidation = async (schema: any, body: unknown) => {
  const next = jest.fn();
  await validateRequest(schema)({ body, params: {}, query: {}, cookies: {} } as any, {} as any, next);
  return next.mock.calls[0][0];
};

const toResponse = (error: unknown) => {
  const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) };
  globalErrorHandler(error, { originalUrl: "/x", method: "POST" } as any, res, jest.fn());
  return { status: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] };
};

describe("zod 4 request validation", () => {
  it("a missing field keeps the 'X is required' message", () => {
    const r = z.object({ name: z.string(requiredError("Name is required")) }).safeParse({});
    expect(r.success).toBe(false);
    expect(r.error!.issues[0].message).toBe("Name is required");
  });

  it("a wrong type keeps Zod's own message, not 'required'", () => {
    const r = z.object({ name: z.string(requiredError("Name is required")) }).safeParse({ name: 5 });
    expect(r.success).toBe(false);
    expect(r.error!.issues[0].message).not.toBe("Name is required");
  });

  it("login without a password answers 400 with the field message", async () => {
    const error = await runValidation(AuthValidation.createLoginZodSchema, { email: "a@example.com" });
    expect(error?.name).toBe("ZodError");
    const { status, body } = toResponse(error);
    expect(status).toBe(400);
    expect(body.message).toBe("Validation Error");
    expect(body.errorMessages).toEqual([{ path: ["body", "password"], message: "Password is required" }]);
  });

  it("a valid login body passes", async () => {
    const error = await runValidation(AuthValidation.createLoginZodSchema, {
      email: "a@example.com",
      password: "x",
    });
    expect(error).toBeUndefined();
  });
});
