/**
 * `/api/parts-lookup` is billable, so its request gate and its reply coercion
 * are pinned here. `safeUrl` is the only thing between a model-supplied
 * `javascript:` link and the rendered page.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_MACHINE_ID_LENGTH,
  MAX_PART_QUERY_LENGTH,
  validateRequest,
} from "../app/api/parts-lookup/contract.ts";
import { MAX_PART_OPTIONS, parsePartsJson, safeUrl } from "../app/api/parts-lookup/schema.ts";

const PICK = /Pick a machine from your inventory/;
const NAME = /Name the part you need/;

test("a machine id and a part query are both required and bounded", () => {
  assert.match(validateRequest({ partQuery: "hydraulic filter" }), PICK);
  assert.match(validateRequest({ machineId: "   ", partQuery: "hydraulic filter" }), PICK);
  assert.match(
    validateRequest({ machineId: "m".repeat(MAX_MACHINE_ID_LENGTH + 1), partQuery: "filter" }),
    PICK,
  );
  assert.match(validateRequest({ machineId: "m1" }), NAME);
  assert.match(validateRequest({ machineId: "m1", partQuery: "  \n " }), NAME);
  assert.match(
    validateRequest({ machineId: "m1", partQuery: "x".repeat(MAX_PART_QUERY_LENGTH + 1) }),
    /under 200 characters/,
  );
  assert.equal(validateRequest({ machineId: "m1", partQuery: "hydraulic return filter" }), null);
  assert.equal(
    validateRequest({
      machineId: "m".repeat(MAX_MACHINE_ID_LENGTH),
      partQuery: "x".repeat(MAX_PART_QUERY_LENGTH),
    }),
    null,
  );
});

test("safeUrl keeps http(s) links and drops everything else", () => {
  assert.equal(safeUrl("https://parts.example.com/p/123"), "https://parts.example.com/p/123");
  assert.equal(safeUrl("http://parts.example.com/"), "http://parts.example.com/");
  assert.equal(safeUrl("javascript:alert(1)"), "");
  assert.equal(safeUrl(" JavaScript:alert(1)"), "");
  assert.equal(safeUrl("data:text/html,<script>alert(1)</script>"), "");
  assert.equal(safeUrl("parts.example.com/p/123"), "");
  assert.equal(safeUrl(""), "");
  assert.equal(safeUrl(undefined), "");
});

const option = (overrides = {}) => ({
  name: "Hydraulic return filter",
  partNumber: "AT308568",
  condition: "New",
  price: "$45.99",
  vendor: "Dealer",
  url: "https://parts.example.com/AT308568",
  fitment: "350G LC",
  confidence: "high",
  notes: "",
  ...overrides,
});

test("a fenced reply is parsed and coerced", () => {
  const reply = JSON.stringify({
    title: "Return filter",
    lede: "Two options.",
    options: [
      option(),
      option({ name: "", partNumber: "", url: "javascript:alert(1)" }),
      option({ name: "", partNumber: "RE1", confidence: "Medium-high", url: "javascript:alert(1)" }),
      option({ partNumber: "", confidence: "LOW" }),
      option({ confidence: "unsure" }),
      "not an object",
    ],
    cautions: ["Check the seal", 7, null],
    disclaimer: "Verify fitment.",
  });
  const data = parsePartsJson("```json\n" + reply + "\n```", "2026-11-27");
  assert.ok(data);
  assert.equal(data.title, "Return filter");
  assert.equal(data.generatedOn, "2026-11-27");
  // The option with neither a name nor a part number, and the non-object, are dropped.
  assert.equal(data.options.length, 4);
  assert.deepEqual(
    data.options.map((o) => o.confidence),
    ["High", "Medium", "Low", ""],
  );
  assert.equal(data.options[1].url, "");
  assert.equal(data.options[0].url, "https://parts.example.com/AT308568");
  assert.deepEqual(data.cautions, ["Check the seal", "7"]);
});

test("a reply with no JSON is null; one with no options is an empty list", () => {
  assert.equal(parsePartsJson("Sorry, I could not find that part.", "2026-11-27"), null);
  const data = parsePartsJson('{"lede": "Nothing found."}', "2026-11-27");
  assert.ok(data);
  assert.deepEqual(data.options, []);
  assert.deepEqual(data.cautions, []);
  assert.equal(data.title, "Parts lookup");
});

test("options are capped and oversized strings truncated", () => {
  const many = Array.from({ length: MAX_PART_OPTIONS + 5 }, (_, i) =>
    option({ partNumber: `P${i}` }),
  );
  const data = parsePartsJson(
    JSON.stringify({
      title: "T".repeat(1000),
      options: [option({ name: "N".repeat(500), notes: "x".repeat(5000) }), ...many],
    }),
    "2026-11-27",
  );
  assert.ok(data);
  assert.equal(data.options.length, MAX_PART_OPTIONS);
  assert.equal(data.title.length, 300);
  assert.equal(data.options[0].name.length, 200);
  assert.equal(data.options[0].notes.length, 400);
});
