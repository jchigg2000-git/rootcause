/**
 * `GET /api/health` and `GET /api/usage`.
 *
 * Health exists to catch a volume that never mounted, so a regression to a
 * static 200 is exactly the failure it must not have: it answers 200 only when
 * `SELECT 1` against app.db succeeds, and a 503 `{status:"degraded"}` whose
 * reason goes to the log, never the body. It never probes observability.db.
 *
 * Usage answers 500 with no app database, and otherwise the current UTC
 * month's token sum from the ledger.
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { registerAppLoader } from "./support/app-loader.mjs";

registerAppLoader();

const { openDatabase } = await import("../app/lib/db.ts");
const { env } = await import("../app/lib/server-env.ts");
const { ensureUsageLedgerSchema, monthStartUtc } = await import("../app/lib/usage.ts");
const health = await import("../app/api/health/route.ts");
const usage = await import("../app/api/usage/route.ts");

// One database for the file: the schema runners memoize per process.
const db = openDatabase(":memory:");
await ensureUsageLedgerSchema(db);

beforeEach(async () => {
  env.APP_DB = db;
  env.OBS_DB = undefined;
  await db.prepare("DELETE FROM usage_ledger").run();
});

const SECRET_DETAIL = "SQLITE_CANTOPEN: /data/db/app.db";
const throwingDb = () => ({
  prepare: () => ({
    bind() {
      return this;
    },
    first: async () => {
      throw new Error(SECRET_DETAIL);
    },
    all: async () => {
      throw new Error(SECRET_DETAIL);
    },
    run: async () => {
      throw new Error(SECRET_DETAIL);
    },
  }),
  batch: async () => {
    throw new Error(SECRET_DETAIL);
  },
});

const quietly = async (fn) => {
  const logged = [];
  const original = console.error;
  console.error = (message) => logged.push(String(message));
  try {
    return { result: await fn(), logged };
  } finally {
    console.error = original;
  }
};

test("health over a working app database answers 200 {status:'ok'} with no-store", async () => {
  const response = await health.GET();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("health with no app database, or one that throws, is a bare 503 degraded", async () => {
  for (const [name, appDb] of [
    ["APP_DB undefined", undefined],
    ["prepare().first() throws", throwingDb()],
  ]) {
    env.APP_DB = appDb;
    const { result: response, logged } = await quietly(() => health.GET());
    assert.equal(response.status, 503, name);
    assert.equal(response.headers.get("cache-control"), "no-store", name);
    const text = await response.text();
    assert.deepEqual(JSON.parse(text), { status: "degraded" }, name);
    assert.ok(!text.includes("SQLITE"), `${name}: the reason must not reach the body`);
    assert.match(logged.join("\n"), /\[health\]/, `${name}: the reason goes to the log`);
  }
});

test("health ignores a broken observability store", async () => {
  env.OBS_DB = throwingDb();
  const response = await health.GET();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("usage is a 500 with no app database, and otherwise the current UTC month's tokens", async () => {
  env.APP_DB = undefined;
  assert.equal((await usage.GET()).status, 500);

  env.APP_DB = db;
  const now = new Date();
  const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15)).toISOString();
  const insert = (ts, tokens) =>
    db
      .prepare("INSERT INTO usage_ledger (ts, operation, tokens) VALUES (?, ?, ?)")
      .bind(ts, "diagnose", tokens)
      .run();
  await insert(lastMonth, 9_000);
  await insert(monthStartUtc(), 300);
  await insert(now.toISOString(), 25);

  const response = await usage.GET();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { monthTokens: 325 });
});
