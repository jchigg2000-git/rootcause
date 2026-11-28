/**
 * `GET` and `PUT /api/settings` at the handler.
 *
 * `activeModel` reaches a billable call, so an id outside MODEL_CATALOG must
 * never be persistable, and a patch is all-or-nothing: one bad key writes none
 * of the others. Provider status crosses the wire as booleans only — never a
 * masked prefix, a length, or the secret itself.
 */
import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";

import { registerAppLoader } from "./support/app-loader.mjs";

registerAppLoader();

const { openDatabase } = await import("../app/lib/db.ts");
const { env } = await import("../app/lib/server-env.ts");
const { MODEL_CATALOG, SETTINGS_DEFAULTS, ensureSettingsSchema } = await import(
  "../app/lib/settings.ts"
);
const { GET, PUT } = await import("../app/api/settings/route.ts");

// One database for the file: the schema runners memoize per process.
const db = openDatabase(":memory:");
await ensureSettingsSchema(db);
env.APP_DB = db;

const savedEnv = { HF_TOKEN: process.env.HF_TOKEN, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(async () => {
  await db.prepare("DELETE FROM app_setting").run();
});

const put = (body) =>
  PUT(new Request("http://localhost:5211/api/settings", { method: "PUT", body }));
const storedKeys = async () =>
  (await db.prepare("SELECT key FROM app_setting ORDER BY key").all()).results.map((row) => row.key);

test("GET returns settings, catalog and provider booleans without the secrets", async () => {
  const hfSecret = "hf_ROUTE_TEST_SECRET_7f3a";
  const anthropicSecret = "sk-ant-ROUTE-TEST-SECRET-91c2";

  for (const [hf, anthropic] of [
    [hfSecret, ""],
    ["   ", anthropicSecret],
  ]) {
    process.env.HF_TOKEN = hf;
    process.env.ANTHROPIC_API_KEY = anthropic;
    const response = await GET();
    assert.equal(response.status, 200);
    const text = await response.text();
    const body = JSON.parse(text);

    assert.deepEqual(Object.keys(body).sort(), ["catalog", "providers", "settings"]);
    assert.deepEqual(body.settings, SETTINGS_DEFAULTS);
    assert.deepEqual(body.catalog, MODEL_CATALOG);
    assert.deepEqual(body.providers, {
      huggingface: Boolean(hf.trim()),
      anthropic: Boolean(anthropic.trim()),
    });
    assert.ok(!text.includes(hfSecret), "the HF token must not cross the wire");
    assert.ok(!text.includes(anthropicSecret), "the Anthropic key must not cross the wire");
    assert.ok(!text.includes("ROUTE_TEST") && !text.includes("ROUTE-TEST"), "not even a fragment");
  }
});

test("an activeModel outside the catalog is a 400 and nothing is persisted", async () => {
  const response = await put(JSON.stringify({ activeModel: "not-in-catalog" }));
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "That model is not in the approved catalog.");
  assert.deepEqual(await storedKeys(), []);
});

test("a mixed patch with one invalid key is a 400 and writes none of its keys", async () => {
  for (const patch of [
    { maxPhotos: 2, activeModel: "not-in-catalog" },
    { activeModel: "claude-haiku-4-5", maxPhotos: 99 },
  ]) {
    const response = await put(JSON.stringify(patch));
    assert.equal(response.status, 400, JSON.stringify(patch));
    assert.deepEqual(await storedKeys(), [], JSON.stringify(patch));
  }
});

test("an unknown key is a 400 naming it", async () => {
  const response = await put(JSON.stringify({ maxPhotos: 2, theme: "dark" }));
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "Unknown setting: theme");
  assert.deepEqual(await storedKeys(), []);
});

test("an array or null body is a 400", async () => {
  for (const body of ["[]", '[{"maxPhotos":2}]', "null"]) {
    const response = await put(body);
    assert.equal(response.status, 400, body);
    assert.equal((await response.json()).error, "Send an object of settings to change.", body);
  }
  assert.deepEqual(await storedKeys(), []);
});

test("a valid PUT returns the updated settings and a following GET agrees", async () => {
  const response = await put(JSON.stringify({ maxPhotos: 2 }));
  assert.equal(response.status, 200);
  const expected = { ...SETTINGS_DEFAULTS, maxPhotos: 2 };
  assert.deepEqual((await response.json()).settings, expected);
  assert.deepEqual((await (await GET()).json()).settings, expected);
});
