/**
 * The Anthropic half of `runChat`, driven through the real SDK against a
 * stubbed `fetch` that speaks server-sent events.
 *
 * The case this exists for is `stop_reason: "pause_turn"`. A grounded call
 * (spec lookup, parts lookup) runs the provider's server-side search loop, and
 * when that loop reaches its iteration limit the turn comes back paused: HTTP
 * 200, a few lines of preamble, no notes. Treated as a finished answer, that
 * preamble went to the formatter as the research notes of a call that had
 * already been billed for the searches. A paused turn is resumed by sending
 * the assistant content back as-is — no extra user message.
 *
 * Nothing leaves the process: `fetch` is replaced before the client is built,
 * the key is fake, and the base URL points at a closed local port so a missed
 * stub fails instead of reaching the network.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { registerAppLoader } from "./support/app-loader.mjs";

registerAppLoader();

const { runChat } = await import("../app/api/diagnose/providers.ts");

/** One streamed Messages API response, as the SDK reads it off the wire. */
function sseMessage({ text, stopReason, inputTokens, outputTokens, searchQuery }) {
  const events = [];
  const send = (type, data) => events.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send("message_start", {
    message: {
      id: `msg_${Math.random().toString(36).slice(2)}`,
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: 1 },
    },
  });
  let index = 0;
  send("content_block_start", { index, content_block: { type: "text", text: "" } });
  send("content_block_delta", { index, delta: { type: "text_delta", text } });
  send("content_block_stop", { index });
  if (searchQuery) {
    index += 1;
    send("content_block_start", {
      index,
      content_block: { type: "server_tool_use", id: "srvtoolu_01", name: "web_search", input: {} },
    });
    send("content_block_delta", {
      index,
      delta: { type: "input_json_delta", partial_json: JSON.stringify({ query: searchQuery }) },
    });
    send("content_block_stop", { index });
  }
  send("message_delta", {
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: outputTokens },
  });
  send("message_stop", {});
  return new Response(events.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** Replaces `fetch` with a queue of canned replies and records every request body. */
function stubAnthropic(replies) {
  const real = globalThis.fetch;
  const saved = {
    key: process.env.ANTHROPIC_API_KEY,
    base: process.env.ANTHROPIC_BASE_URL,
  };
  process.env.ANTHROPIC_API_KEY = "test-key-not-real";
  process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:9";
  const bodies = [];
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    const next = replies.length > 1 ? replies.shift() : replies[0];
    if (next === "hang") {
      // A provider that never answers: settles only when the caller aborts.
      return new Promise((_resolve, reject) => {
        const abort = () => reject(init.signal.reason ?? new DOMException("aborted", "AbortError"));
        if (init.signal?.aborted) abort();
        else init.signal?.addEventListener("abort", abort, { once: true });
      });
    }
    return next();
  };
  bodies.restore = () => {
    globalThis.fetch = real;
    for (const [name, value] of [
      ["ANTHROPIC_API_KEY", saved.key],
      ["ANTHROPIC_BASE_URL", saved.base],
    ]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  return bodies;
}

const researchRequest = {
  model: "claude-sonnet-5",
  operation: "parts-research",
  system: "Research the part.",
  context: "Part needed: cab air filter",
  images: [],
  transcript: [],
  handoff: "Write your notes.",
  maxTokens: 8_000,
  timeoutMs: 10_000,
  effort: "low",
  search: { maxSearches: 3, maxFetches: 2 },
};

test("a paused server-tool turn is resumed, and the notes are the whole turn's text", async () => {
  const bodies = stubAnthropic([
    () =>
      sseMessage({
        text: "Searching dealer listings. ",
        stopReason: "pause_turn",
        inputTokens: 100,
        outputTokens: 20,
        searchQuery: "259D cab air filter",
      }),
    () =>
      sseMessage({
        text: "Found three listings: AT332908.",
        stopReason: "end_turn",
        inputTokens: 150,
        outputTokens: 30,
      }),
  ]);
  try {
    const outcome = await runChat(researchRequest);
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.content, "Searching dealer listings. Found three listings: AT332908.");
    assert.equal(outcome.truncated, false);
    // Both calls were billed, so both count.
    assert.deepEqual(outcome.usage, { inputTokens: 250, outputTokens: 50 });

    assert.equal(bodies.length, 2, "the paused turn was not resumed");
    const resumed = bodies[1].messages;
    const last = resumed.at(-1);
    // Resumed by echoing the assistant content, with nothing appended after it.
    assert.equal(last.role, "assistant");
    assert.ok(
      last.content.some((block) => block.type === "server_tool_use"),
      "the pending server_tool_use block was not sent back",
    );
    assert.deepEqual(resumed.slice(0, -1), bodies[0].messages, "the earlier turns changed");
    // Same request otherwise: the tools must still be there to resume with.
    assert.deepEqual(bodies[1].tools, bodies[0].tools);
  } finally {
    bodies.restore();
  }
});

test("a turn that never stops pausing ends as a failure, not as partial notes", async () => {
  const bodies = stubAnthropic([
    () =>
      sseMessage({
        text: "Still searching. ",
        stopReason: "pause_turn",
        inputTokens: 100,
        outputTokens: 10,
        searchQuery: "filter",
      }),
  ]);
  try {
    const outcome = await runChat(researchRequest);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.status, 502);
    assert.match(outcome.message, /did not finish/);
    assert.equal(bodies.length, 3, "the first call plus two resumes, never an open loop");
    // All three segments were billed; the failure must still say so, or the
    // usage ledger and telemetry never see the spend.
    assert.deepEqual(outcome.usage, { inputTokens: 300, outputTokens: 30 });
  } finally {
    bodies.restore();
  }
});

test("an ordinary finished turn is one call, unchanged", async () => {
  const bodies = stubAnthropic([
    () =>
      sseMessage({ text: "Notes.", stopReason: "end_turn", inputTokens: 40, outputTokens: 5 }),
  ]);
  try {
    const outcome = await runChat(researchRequest);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.content, "Notes.");
    assert.deepEqual(outcome.usage, { inputTokens: 40, outputTokens: 5 });
    assert.equal(bodies.length, 1);
  } finally {
    bodies.restore();
  }
});

test("a resumed turn that ends without notes is a failure, not the preamble", async () => {
  // The preamble before a pause is narration ("Searching dealer listings."),
  // not notes. If the resumed segment then finishes with no text at all, the
  // preamble is all there is, and handing it to the formatter is the bug the
  // resume exists to prevent.
  const bodies = stubAnthropic([
    () =>
      sseMessage({
        text: "Pre. ",
        stopReason: "pause_turn",
        inputTokens: 100,
        outputTokens: 10,
        searchQuery: "filter",
      }),
    () => sseMessage({ text: "", stopReason: "end_turn", inputTokens: 120, outputTokens: 4 }),
  ]);
  try {
    const outcome = await runChat(researchRequest);
    assert.equal(outcome.ok, false, JSON.stringify(outcome));
    assert.equal(outcome.status, 502);
    assert.equal(bodies.length, 2);
  } finally {
    bodies.restore();
  }
});

test("timeoutMs bounds the whole resumed turn, and a timeout says so", async () => {
  // Each resume used to get a fresh `timeoutMs` (plus an SDK retry), so a
  // turn that paused twice could hold the operator's page for several times
  // the route's stated ceiling. And the SDK's own timeout error is an
  // `APIError`, so it was reported as the model "rejecting" the request.
  const bodies = stubAnthropic([
    () =>
      sseMessage({
        text: "Searching. ",
        stopReason: "pause_turn",
        inputTokens: 100,
        outputTokens: 10,
        searchQuery: "filter",
      }),
    "hang",
  ]);
  const started = Date.now();
  try {
    const outcome = await runChat({ ...researchRequest, timeoutMs: 300 });
    const elapsed = Date.now() - started;
    assert.equal(outcome.ok, false);
    assert.match(outcome.message, /took too long/);
    assert.ok(elapsed < 1_000, `the turn ran ${elapsed}ms against a 300ms ceiling`);
  } finally {
    bodies.restore();
  }
});

test("an unreachable provider reads as unreachable, not as a rejection", async () => {
  const bodies = stubAnthropic([
    () => {
      throw new TypeError("fetch failed");
    },
  ]);
  try {
    const outcome = await runChat(researchRequest);
    assert.equal(outcome.ok, false);
    assert.match(outcome.message, /could not be reached/);
  } finally {
    bodies.restore();
  }
});

test("max_tokens on the final segment still reads as truncated", async () => {
  const bodies = stubAnthropic([
    () => sseMessage({ text: "Cut", stopReason: "max_tokens", inputTokens: 40, outputTokens: 8_000 }),
  ]);
  try {
    const outcome = await runChat(researchRequest);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.truncated, true);
  } finally {
    bodies.restore();
  }
});
