// Multipart routes carry JSON in a string field; the global sanitizeMongo only
// saw a string, so `$set` / `__proto__` inside it reached the services.
import { parseRequestBody } from "../../src/app/middlewares/parseBody";

const run = (body: unknown) =>
  new Promise<any>((resolve, reject) => {
    const req: any = { body };
    parseRequestBody()(req, {} as any, (err?: unknown) => (err ? reject(err) : resolve(req.body)));
  });

describe("parseRequestBody strips operators after JSON parsing", () => {
  it("drops $-keys hidden in a multipart data string", async () => {
    const body = await run({
      data: JSON.stringify({ name: "Fairfax", $set: { payersId: "x" }, rate: { $gt: 0 } }),
    });
    const flat = JSON.stringify(body);
    expect(flat).toContain("Fairfax");
    expect(flat).not.toContain("$set");
    expect(flat).not.toContain("$gt");
  });

  it("drops __proto__ (prototype pollution)", async () => {
    const body = await run({ data: '{"name":"a","__proto__":{"isAdmin":true}}' });
    expect(({} as any).isAdmin).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(body, "__proto__")).toBe(false);
  });
});
