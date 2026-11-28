/**
 * The usage ledger (`app/lib/usage.ts`) backs the Settings month-to-date
 * figure and the 13-month retention claim. It records; it never refuses, and
 * it must never break the request that produced the usage.
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { registerAppLoader } from "./support/app-loader.mjs";

registerAppLoader();

const { openDatabase } = await import("../app/lib/db.ts");
const { monthStartUtc, monthlyTokensUsed, recordUsage, tokensOf, ensureUsageLedgerSchema } =
  await import("../app/lib/usage.ts");

// One database for the file: the schema runners memoize per process.
const db = openDatabase(":memory:");
await ensureUsageLedgerSchema(db);

beforeEach(async () => {
  await db.prepare("DELETE FROM usage_ledger").run();
});

const rows = async () =>
  (await db.prepare("SELECT ts, operation, tokens FROM usage_ledger ORDER BY ts").all()).results;
const insert = (ts, tokens) =>
  db
    .prepare("INSERT INTO usage_ledger (ts, operation, tokens) VALUES (?, ?, ?)")
    .bind(ts, "seed", tokens)
    .run();
const monthsAgo = (n) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - n, 2)).toISOString();
};

test("monthStartUtc is the first instant of the UTC month", () => {
  assert.equal(monthStartUtc(new Date("2026-08-17T23:59:59Z")), "2026-08-01T00:00:00.000Z");
  assert.equal(monthStartUtc(new Date("2026-12-31T23:59:59Z")), "2026-12-01T00:00:00.000Z");
});

test("tokensOf sums input and output, null when there is nothing to record", () => {
  assert.equal(tokensOf(null), null);
  assert.equal(tokensOf(undefined), null);
  assert.equal(tokensOf({ inputTokens: null, outputTokens: null }), null);
  assert.equal(tokensOf({ inputTokens: 120, outputTokens: null }), 120);
  assert.equal(tokensOf({ inputTokens: null, outputTokens: 30 }), 30);
  assert.equal(tokensOf({ inputTokens: 120, outputTokens: 30 }), 150);
});

test("recordUsage inserts a row, and nothing when usage is empty", async () => {
  await recordUsage(db, "diagnose", { inputTokens: 100, outputTokens: 50 });
  await recordUsage(db, "diagnose", { inputTokens: null, outputTokens: null });
  await recordUsage(db, "diagnose", null);
  const recorded = await rows();
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].operation, "diagnose");
  assert.equal(recorded[0].tokens, 150);
});

test("recordUsage prunes rows older than 13 months and keeps newer ones", async () => {
  await insert(monthsAgo(14), 1);
  await insert(monthsAgo(12), 2);
  await recordUsage(db, "spec-lookup", { inputTokens: 3, outputTokens: 0 });
  assert.deepEqual(
    (await rows()).map((row) => row.tokens),
    [2, 3],
  );
});

test("monthlyTokensUsed counts only the current UTC month", async () => {
  await insert(monthsAgo(1), 1000);
  await insert(new Date().toISOString(), 40);
  await insert(monthStartUtc(), 2);
  assert.equal(await monthlyTokensUsed(db), 42);
});

test("recordUsage never throws when the database is broken", async () => {
  const broken = {
    prepare: () => ({
      bind() {
        return this;
      },
      first: async () => null,
      all: async () => ({ results: [] }),
      run: async () => ({ meta: { changes: 0, lastRowId: 0 } }),
    }),
    batch: async () => {
      throw new Error("disk I/O error");
    },
  };
  const logged = [];
  const original = console.error;
  console.error = (message) => logged.push(message);
  try {
    await assert.doesNotReject(
      recordUsage(broken, "diagnose", { inputTokens: 1, outputTokens: 1 }),
    );
  } finally {
    console.error = original;
  }
  assert.match(logged.join("\n"), /\[usage\] failed to record usage: disk I\/O error/);
});
