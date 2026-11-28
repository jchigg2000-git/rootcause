/**
 * `GET /api/observability` — the endpoint-level half of the telemetry panel.
 *
 * `observability-contract.test.mjs` pins the pure rollup math; this pins what
 * the handler does with the store: it always answers 200 with no-store (a
 * zeroed payload when the store is absent or broken, never a 500), it prunes on
 * read by age (14 days) and by row count (newest 20,000), and it hands the
 * panel at most 40 recent calls, newest first.
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { registerAppLoader } from "./support/app-loader.mjs";

registerAppLoader();

const { openDatabase } = await import("../app/lib/db.ts");
const { env } = await import("../app/lib/server-env.ts");
const { ensureObservabilitySchema } = await import("../app/lib/observability.ts");
const { emptyPayload } = await import("../app/api/observability/stats.ts");
const { GET } = await import("../app/api/observability/route.ts");

// One database for the file: the schema runners memoize per process.
const db = openDatabase(":memory:");
await ensureObservabilitySchema(db);

beforeEach(async () => {
  env.OBS_DB = db;
  await db.prepare("DELETE FROM llm_telemetry").run();
});

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days) => new Date(Date.now() - days * DAY_MS).toISOString();
const insert = (ts, durationMs) =>
  db
    .prepare(
      `INSERT INTO llm_telemetry
         (ts, operation, provider, model, duration_ms, input_tokens, output_tokens, ok, status, truncated)
       VALUES (?, 'interview', 'anthropic', 'claude-sonnet-5', ?, 10, 5, 1, NULL, 0)`,
    )
    .bind(ts, durationMs)
    .run();
const stored = async () =>
  (await db.prepare("SELECT duration_ms FROM llm_telemetry ORDER BY id").all()).results.map(
    (row) => row.duration_ms,
  );

const captureErrors = async (fn) => {
  const logged = [];
  const original = console.error;
  console.error = (message) => logged.push(String(message));
  try {
    return { result: await fn(), logged };
  } finally {
    console.error = original;
  }
};

test("with no telemetry store, GET answers 200, a zeroed payload and no-store", async () => {
  env.OBS_DB = undefined;
  const response = await GET();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), emptyPayload());
});

test("a read prunes rows older than 14 days and keeps rows inside the window", async () => {
  await insert(daysAgo(15), 1);
  await insert(daysAgo(13), 2);
  const response = await GET();
  assert.equal(response.status, 200);
  assert.deepEqual(await stored(), [2]);
  assert.deepEqual(
    (await response.json()).recentCalls.map((call) => call.durationMs),
    [2],
  );
});

test("a read caps the store at the newest 20,000 rows and returns 40 recent calls, newest first", async () => {
  const seeded = 20_005;
  // One statement rather than 20k round trips; duration_ms doubles as the insert order.
  await db
    .prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO llm_telemetry
         (ts, operation, provider, model, duration_ms, input_tokens, output_tokens, ok, status, truncated)
       SELECT ?, 'report', 'anthropic', 'claude-sonnet-5', i, 1, 1, 1, NULL, 0 FROM n`,
    )
    .bind(seeded, new Date().toISOString())
    .run();

  const response = await GET();
  assert.equal(response.status, 200);

  const remaining = await db
    .prepare("SELECT COUNT(*) AS count, MIN(duration_ms) AS oldest FROM llm_telemetry")
    .first();
  assert.equal(remaining.count, 20_000);
  assert.equal(remaining.oldest, seeded - 20_000 + 1, "the oldest rows are the ones dropped");

  const { recentCalls } = await response.json();
  assert.equal(recentCalls.length, 40);
  assert.deepEqual(
    recentCalls.map((call) => call.durationMs),
    Array.from({ length: 40 }, (_, index) => seeded - index),
  );
});

test("a store whose prepare() throws still answers 200 with a zeroed payload, and logs why", async () => {
  env.OBS_DB = {
    prepare() {
      throw new Error("SQLITE_CORRUPT: database disk image is malformed");
    },
    batch: async () => {
      throw new Error("SQLITE_CORRUPT: database disk image is malformed");
    },
  };
  const { result: response, logged } = await captureErrors(() => GET());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), emptyPayload());
  assert.match(logged.join("\n"), /\[observability\] telemetry read failed/);
});
