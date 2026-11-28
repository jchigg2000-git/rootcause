/**
 * The five non-billable JSON write routes cap their request bodies.
 *
 * They used to call `request.json()` with no limit, so the whole body was
 * buffered before the validator's own length caps ever ran — memory anyone who
 * can reach the `0.0.0.0`-bound, auth-less server can make it spend. Each now
 * reads through `readJsonBody` (`app/lib/http.ts`), and an over-cap body is a
 * 413 before any database work.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { registerAppLoader } from "./support/app-loader.mjs";

registerAppLoader();

const { openDatabase } = await import("../app/lib/db.ts");
const { env } = await import("../app/lib/server-env.ts");
const inventory = await import("../app/api/inventory/route.ts");
const machine = await import("../app/api/inventory/[id]/route.ts");
const service = await import("../app/api/inventory/[id]/service/route.ts");
const outcome = await import("../app/api/library/[id]/outcome/route.ts");
const settings = await import("../app/api/settings/route.ts");

// One database for the file: the schema runners memoize per process.
env.APP_DB = openDatabase(":memory:");

const send = (method, body) =>
  new Request("http://localhost:5211/api/x", { method, body });
const context = { params: Promise.resolve({ id: "does-not-matter" }) };
const machineBody = { year: "2014", make: "John Deere", model: "350G LC", hours: "5400" };

test("an oversized body is refused with a 413 on every write route", async () => {
  const huge = JSON.stringify({ ...machineBody, maintenance: "x".repeat(64 * 1024) });
  const cases = [
    ["POST /api/inventory", () => inventory.POST(send("POST", huge))],
    ["PUT /api/inventory/[id]", () => machine.PUT(send("PUT", huge), context)],
    ["POST /api/inventory/[id]/service", () => service.POST(send("POST", huge), context)],
    ["POST /api/library/[id]/outcome", () => outcome.POST(send("POST", huge), context)],
    ["PUT /api/settings", () => settings.PUT(send("PUT", huge))],
  ];
  for (const [name, call] of cases) {
    const response = await call();
    assert.equal(response.status, 413, name);
    assert.equal((await response.json()).error, "The request is too large.", name);
  }
  // Unparseable is still a 400, not a 413 or a 500.
  assert.equal((await inventory.POST(send("POST", "not json"))).status, 400);
});

test("a normal inventory POST still creates the machine", async () => {
  const response = await inventory.POST(send("POST", JSON.stringify(machineBody)));
  assert.equal(response.status, 201);
  assert.equal((await response.json()).machine.make, "John Deere");
});
