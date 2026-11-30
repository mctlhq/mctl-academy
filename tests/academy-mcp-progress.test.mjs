import { test } from "node:test";
import assert from "node:assert/strict";
import { loadAcademyCatalog } from "../server/academy/catalog.mjs";
import { registerProgressTool, PROGRESS_SCOPE } from "../server/academy/progress-tool.mjs";
import { mountPersonalMcp } from "../server/academy/mcp-me.mjs";
import { Hono } from "hono";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

const catalog = loadAcademyCatalog(writeGeneratedFixture());

function harness(getUserAttemptLog) {
  /** @type {any} */
  let def;
  const server = /** @type {any} */ ({
    registerTool: (name, config, handler) => {
      def = { name, config, handler };
    },
  });
  registerProgressTool(server, { catalog, getUserAttemptLog });
  return def;
}

/** @param {any} userId */
const auth = (userId) => ({ authInfo: { extra: { userId } } });
const row = (questionId, correct, at, id = 1) => ({
  id,
  questionId,
  domain: "domain-1",
  correct,
  attemptedAt: at,
});

function capture() {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => lines.push(a.join(" "));
  return { lines, stop: () => (console.error = orig) };
}

test("registers one strict, read-only tool", () => {
  const def = harness(async () => []);
  assert.equal(def.name, "academy_get_progress");
  assert.equal(def.config.annotations.readOnlyHint, true);
  assert.equal(def.config.annotations.destructiveHint, false);
  assert.equal(def.config.annotations.idempotentHint, true);
  assert.equal(def.config.annotations.openWorldHint, false);
  assert.equal(def.config.inputSchema.safeParse({ courseId: "course-one" }).success, true);
  assert.equal(def.config.inputSchema.safeParse({ courseId: "course-one", userId: "b" }).success, false);
  assert.equal(def.config.inputSchema.safeParse({ courseId: "Bad Id" }).success, false);
});

test("returns stats plus scope, with no identity or question id", async () => {
  const seen = [];
  const def = harness(async (uid) => {
    seen.push(uid);
    return [
      row("q-fixture0000001", true, new Date("2026-01-01T00:00:00Z"), 1),
      row("q-fixture0000002", false, "2026-01-01T00:00:00Z", 2),
      row("q-retired", true, "2026-01-01T00:00:00Z", 3),
    ];
  });
  const res = await def.handler({ courseId: "course-one" }, auth("user-secret-1"));
  assert.equal(res.isError, undefined);
  const s = res.structuredContent;
  assert.equal(s.scope, PROGRESS_SCOPE);
  assert.equal(s.totalBankQuestions, 3);
  assert.equal(s.totalAttempted, 2);
  assert.equal(s.totalCorrect, 1);
  assert.equal(s.totalMistakes, 1);
  assert.equal(s.domainProgress[0].domainTitle, "First");
  assert.deepEqual(seen, ["user-secret-1"]);
  const text = JSON.stringify(res);
  for (const leak of ["user-secret-1", "q-fixture", "q-retired", "Secret"]) assert.ok(!text.includes(leak));
});

test("no rows gives zero counts, not an error", async () => {
  const def = harness(async () => []);
  const res = await def.handler({ courseId: "course-one" }, auth("u"));
  assert.equal(res.isError, undefined);
  assert.equal(res.structuredContent?.totalAttempted, 0);
  assert.equal(res.structuredContent.totalUnseen, 3);
});

test("missing identity is unauthorized and unknown course is not_found, both without a read", async () => {
  let reads = 0;
  const def = harness(async () => {
    reads += 1;
    return [];
  });
  for (const extra of [undefined, {}, { authInfo: {} }, { authInfo: { extra: {} } }, auth(""), auth(7)]) {
    const res = await def.handler({ courseId: "course-one" }, extra);
    assert.equal(res.structuredContent.error.code, "unauthorized");
  }
  const nf = await def.handler({ courseId: "nope" }, auth("u"));
  assert.equal(nf.structuredContent.error.code, "not_found");
  assert.equal(reads, 0);
});

test("a second course does not change the first", async () => {
  const log = [row("q-fixture0000001", true, "2026-01-01T00:00:00Z")];
  const def = harness(async () => log);
  const two = await def.handler({ courseId: "course-two" }, auth("u"));
  assert.equal(two.structuredContent.totalAttempted, 0);
  assert.equal(two.structuredContent.totalBankQuestions, 0);
  const one = await def.handler({ courseId: "course-one" }, auth("u"));
  assert.equal(one.structuredContent.totalAttempted, 1);
});

test("a failing or malformed read is progress_unavailable, logged once with a fixed line", async () => {
  const cases = [
    async () => {
      throw new Error("relation attempts SECRET-SQL");
    },
    async () => ({}),
    async () => [row("q-fixture0000001", "yes", "2026-01-01T00:00:00Z")],
    async () => [row("q-fixture0000001", true, "not a date")],
  ];
  for (const reader of cases) {
    const cap = capture();
    try {
      const res = await harness(reader).handler({ courseId: "course-one" }, auth("user-secret-1"));
      assert.equal(res.isError, true);
      assert.equal(res.structuredContent.error.code, "progress_unavailable");
      assert.deepEqual(cap.lines, ["[mcp] academy_get_progress: progress_unavailable"]);
    } finally {
      cap.stop();
    }
  }
});

test("mounting with auth config but no catalogue or registerTools throws", () => {
  const config = /** @type {any} */ ({ publicBaseUrl: "https://x.test", resource: "https://x.test/mcp/me" });
  /** @type {any} */
  const base = {
    config,
    verifier: { verify: async () => ({ ok: false }) },
    asServerMetadata: async () => ({}),
  };
  assert.throws(() => mountPersonalMcp(new Hono(), base), /catalogue/);
  assert.equal(mountPersonalMcp(new Hono(), { ...base, registerTools: () => {} }), true);
  assert.equal(mountPersonalMcp(new Hono(), { ...base, catalog, getUserAttemptLog: async () => [] }), true);
  assert.equal(mountPersonalMcp(new Hono(), /** @type {any} */ ({})), false);
});
