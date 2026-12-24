// QA 24 Dec 2026 #2: the first load of the trip lists took 6-7 s, a repeat
// 0.6 s. The full JSON was sent uncompressed the first time; a repeat was a 304.
import http from "http";
import { AddressInfo } from "net";
import { gunzipSync } from "zlib";
import { randomBytes } from "crypto";

const id = () => randomBytes(12).toString("hex");
const trips = Array.from({ length: 45 }, (_, i) => ({
  _id: id(),
  serviceDate: "2026-12-28",
  pickupTime: `0${1 + (i % 9)}:15 PM`,
  pickupLocation: [-77 - Math.random(), 37 + Math.random()],
  bookingStatus: i % 2 ? "assigned" : "confirmed",
  auditTrail: Array.from({ length: 12 }, () => ({
    _id: id(),
    actor: id(),
    action: "edited",
    at: new Date(Date.now() - Math.random() * 1e9).toISOString(),
    changes: [{ field: "driverId", from: id(), to: id() }],
  })),
}));

jest.mock("../src/app/routes", () => {
  const router = jest.requireActual("express").Router();
  router.get("/list", (_req: any, res: any) => res.json({ success: true, data: trips }));
  return { __esModule: true, default: router };
});
jest.mock("../src/app/modules/maps", () => ({
  MapsRoutes: jest.requireActual("express").Router(),
}));
jest.mock("../src/services/rate-limiter", () => {
  const pass = (_req: any, _res: any, next: any) => next();
  return { apiLimiter: pass, mapsLimiter: pass };
});
jest.mock("../src/helpers/handleStripeWebhook", () => ({ __esModule: true, default: jest.fn() }));

import app from "../src/app";

let server: http.Server;
const ask = (headers: Record<string, string>, method = "GET") =>
  new Promise<{ status?: number; headers: http.IncomingHttpHeaders; body: Buffer }>((ok, fail) => {
    http
      .request(
        { port: (server.address() as AddressInfo).port, path: "/api/v1/list", method, headers },
        (res) => {
          const parts: Buffer[] = [];
          res.on("data", (p) => parts.push(p));
          res.on("end", () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
        },
      )
      .on("error", fail)
      .end();
  });

beforeAll((done) => void (server = app.listen(0, "127.0.0.1", done)));
afterAll((done) => void server.close(done));

describe("API responses", () => {
  it("a list is compressed and unpacks to the same data", async () => {
    const plain = await ask({});
    const small = await ask({ "accept-encoding": "gzip" });
    if (process.env.QA12_SIZES) process.stderr.write(`45 trips: ${plain.body.length} -> ${small.body.length} bytes\n`);
    expect(small.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(small.body).equals(plain.body)).toBe(true);
    expect(small.body.length).toBeLessThan(plain.body.length / 2);
  });

  it("an unchanged list is still a 304 without a body", async () => {
    const first = await ask({ "accept-encoding": "gzip" });
    const again = await ask({ "accept-encoding": "gzip", "if-none-match": String(first.headers.etag) });
    expect(again.status).toBe(304);
    expect(again.body).toHaveLength(0);
  });

  it("the browser may keep the CORS check", async () => {
    const res = await ask(
      { origin: "https://dashboard.example.com", "access-control-request-method": "GET" },
      "OPTIONS",
    );
    expect(res.headers["access-control-max-age"]).toBe("7200");
  });
});
