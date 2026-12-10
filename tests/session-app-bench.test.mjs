import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { BenchRefusal, METHOD, acceptedSnapshot } from "../scripts/bench/practice-session-latency.mjs";
import {
  TOOL_OF,
  asBenchAnswer,
  assertAppPoolUsed,
  isEntryPoint,
  mcpSender,
} from "./session-app/mcp-submit-bench.mjs";
import { createSessionHarness } from "./session-app/session-harness.mjs";

// The MCP-submit variant of the T14 latency run (issue #708, task 3 of slice A5a): its logic and its refusal
// rule, and one run of the whole thing on a small method in a process of its own. The 200,000-row run is
// not part of the suite; its numbers are in tests/session-app/CONFORMANCE.md as LOCAL.
const rpc = (result) => ({ jsonrpc: "2.0", id: 1, result });

test("a tool result becomes the bench's answer: success 200, a typed refusal 409, anything else never 200", () => {
  const snapshot = { sessionId: "s", counts: { answered: 0 }, status: "active", currentItem: {} };
  assert.deepEqual(asBenchAnswer(200, rpc({ structuredContent: { snapshot }, content: [] })), {
    status: 200,
    body: { snapshot },
  });
  assert.equal(
    asBenchAnswer(200, rpc({ isError: true, structuredContent: { error: { code: "x" } } })).status,
    409,
  );
  assert.equal(
    asBenchAnswer(200, { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "no" } }).status,
    502,
  );
  assert.equal(asBenchAnswer(200, null).status, 502);
  assert.equal(asBenchAnswer(200, rpc(undefined)).status, 502);
  assert.equal(asBenchAnswer(429, null).status, 429);
  assert.equal(asBenchAnswer(401, { error: "invalid_token" }).status, 401);
});

test("no refusal is ever a sample: the T14 drive rejects what the MCP path refused", () => {
  const refused = asBenchAnswer(
    200,
    rpc({ isError: true, structuredContent: { error: { code: "daily_limit_reached" } } }),
  );
  assert.throws(() => acceptedSnapshot("submit", refused, { answered: 1 }), BenchRefusal);
  const bodyless = asBenchAnswer(200, rpc({ content: [] }));
  assert.throws(() => acceptedSnapshot("start", bodyless), BenchRefusal);
  assert.throws(() => acceptedSnapshot("get", asBenchAnswer(200, null)), BenchRefusal);
});

test("each bench operation calls the tool of its name, over the real personal router", async () => {
  const seen = [];
  const stub = new Proxy(
    {},
    {
      get: (_t, op) => async (_user, args) => {
        seen.push([op, args]);
        return { snapshot: { sessionId: "s" }, resumed: false };
      },
    },
  );
  const harness = createSessionHarness({
    service: /** @type {any} */ (stub),
    bank: { getCourse: () => undefined },
  });
  const send = mcpSender(harness.app, 3);
  // The schema of the tool, not the stub, refuses a payload that is not the tool's: nothing reaches the service.
  const refused = await send("submit", { id: "learner-1" }, { marker: "submit" });
  assert.notEqual(refused.status, 200);
  assert.equal(seen.length, 0);
  const sessionId = randomUUID();
  const payloads = {
    start: { courseId: "course-one", idempotencyKey: randomUUID() },
    get: { sessionId },
    submit: {
      sessionId,
      expectedSessionVersion: 1,
      questionId: "q-synth0000000",
      questionRevision: "0".repeat(64),
      action: "answer",
      optionId: "a",
      idempotencyKey: randomUUID(),
    },
  };
  for (const op of /** @type {const} */ (["start", "get", "submit"])) {
    const answer = await send(op, { id: "learner-1" }, payloads[op]);
    assert.equal(answer.status, 200, op);
  }
  assert.deepEqual(
    seen.map(([op]) => op),
    ["start", "get", "submit"],
  );
  assert.deepEqual(TOOL_OF, {
    start: "academy_start_session",
    get: "academy_get_session",
    submit: "academy_submit_answer",
  });
});

test("a service on another pool ends the run: the app pool must have lent a client to every submit", () => {
  assert.doesNotThrow(() => assertAppPoolUsed({ count: 10 }, 10));
  assert.throws(() => assertAppPoolUsed({ count: 9 }, 10), /another pool/);
  assert.throws(() => assertAppPoolUsed({ count: 0 }, 1), /another pool/);
});

test("the method is the T14 one, and the module is not an entry point when imported", () => {
  assert.equal(METHOD.concurrency, 15);
  assert.equal(METHOD.attempts, 200_000);
  assert.equal(METHOD.runs, 5);
  assert.equal(isEntryPoint(fileURLToPath(import.meta.url)), false);
  // The file itself is the entry point; a path that does not exist or cannot be resolved is not (fail closed).
  const self = fileURLToPath(new URL("./session-app/mcp-submit-bench.mjs", import.meta.url));
  assert.equal(isEntryPoint(self, new URL("./session-app/mcp-submit-bench.mjs", import.meta.url).href), true);
  assert.equal(isEntryPoint("/nonexistent/synthetic-entry.mjs"), false);
});

test(
  "a whole run on a small method: LOCAL header, the exclusions, a verdict line and the load",
  { timeout: 240_000 },
  () => {
    if (!process.env.DATABASE_URL) return;
    const root = fileURLToPath(new URL("..", import.meta.url));
    const code = `
    import { measureMcp } from "./tests/session-app/mcp-submit-bench.mjs";
    import { METHOD } from "./scripts/bench/practice-session-latency.mjs";
    const method = { ...METHOD, attempts: 20000, runs: 2, concurrency: 4, warmupSubmits: 10, measuredSubmits: 60 };
    const r = await measureMcp({ method, log: (l) => console.log(l) });
    process.exit(r.exitCode);`;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
      cwd: root,
      env: { ...process.env, BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? "bench-test-secret" },
      encoding: "utf8",
      timeout: 220_000,
    });
    const out = `${res.stdout}\n${res.stderr}`;
    assert.ok([0, 1].includes(res.status ?? -1), `exit ${res.status}\n${out.slice(-2000)}`);
    assert.match(res.stdout, /LOCAL measurement of an MCP submit/);
    assert.match(res.stdout, /Not included \(none exists yet, #746\)/);
    assert.match(res.stdout, /verdict: (met|not_met|inconclusive)/);
    assert.match(res.stdout, /machine load average \(1 min\) when the runs began/);
    assert.match(res.stdout, /bearer check \(stub, not measured/);
  },
);
