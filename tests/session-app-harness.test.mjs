import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import pg from "pg";
import { createSessionService } from "../server/academy/session/service.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import { newUser } from "./helpers/session-fixture.mjs";
import { ERAS } from "./session-app/eras.mjs";
import {
  ANSWERABLE_KEY,
  SESSION_APP_HTML,
  SESSION_APP_MIME,
  SESSION_APP_URI,
  SESSION_TOOLS,
  createSessionHarness,
  tokenFor,
} from "./session-app/session-harness.mjs";
import {
  cleanSyntheticBanks,
  seeded,
  syntheticBank,
  syntheticBundle,
} from "./session-app/synthetic-bank.mjs";

// Issue #708, slice A5a: the session tools of the harness over the real A4 service, and the view document.
// Synthetic questions only (D3). The database is a throwaway one, as in tests/session-service.test.mjs.
const db = await createThrowawayDb();
const SKIP = db.skip ?? false;
/** @type {pg.Pool} */
let pool;
before(async () => {
  if (SKIP) return;
  await migrateMain(db.url, "up");
  pool = new pg.Pool({ connectionString: db.url, max: 8 });
});
after(async () => {
  await pool?.end();
  await db.drop();
  cleanSyntheticBanks();
});
const it = (/** @type {string} */ name, /** @type {() => Promise<void> | void} */ fn) =>
  test(name, { skip: SKIP }, fn);

/** The digest of the view document: a changed byte is a new version of the URI, never a new digest here. */
const PUBLISHED = { [SESSION_APP_URI]: "c206a731bec5b265120e75b5d870954732fa500c581e2432ec4a55cdc2b4d646" };
const sha = (/** @type {string} */ text) => createHash("sha256").update(text).digest("hex");

/** The static scan of the view document (T10): every pattern that must not appear, and any URL but the one link. */
function staticFindings(/** @type {string} */ html) {
  const forbidden = [
    /<script[^>]+src=/i,
    /<link\b/i,
    /<img\b|<iframe\b|<object\b|<embed\b|<form\b|<a\b[^>]*href/i,
    /<base\b|<meta\b[^>]*refresh|<video\b|<audio\b|<source\b|<track\b/i,
    /\b(src|href|action|formaction|poster|data)\s*=\s*["']?\/\//i,
    /new\s+Image\b|createElement\(\s*["'`](img|iframe|script|link|object|embed|video|audio|source|form|base|meta)["'`]/,
    /@import|url\(/,
    /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts|import\s*\(/,
    /localStorage|sessionStorage|indexedDB|document\.cookie|caches\b/,
    /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function/,
    /ui\/message|ui\/update-model-context/,
  ];
  const found = forbidden.filter((pattern) => pattern.test(html)).map(String);
  const urls = [...new Set(html.match(/https?:\/\/[^\s"'`)<]*/g) ?? [])];
  for (const url of urls) if (url !== "https://academy.mctl.ai/") found.push(`url ${url}`);
  return found;
}

function setup({ bank = syntheticBank(), answerable = true, seed = 7, extras = {} } = {}) {
  const service = createSessionService({ pool, bank, random: seeded(seed) });
  const harness = createSessionHarness({ service, bank, answerable, extras });
  return { bank, service, harness };
}

const connect = async (era, harness, userId) => ERAS[era](harness.app, harness.url, tokenFor(userId));
const call = (client, name, args) => client.callTool({ name, arguments: args });
const start = (client, extra = {}) =>
  call(client, "academy_start_session", { courseId: "course-one", idempotencyKey: randomUUID(), ...extra });
const submitArgs = (snapshot, optionId = "a", extra = {}) => ({
  sessionId: snapshot.sessionId,
  expectedSessionVersion: snapshot.sessionVersion,
  questionId: snapshot.currentItem.questionId,
  questionRevision: snapshot.currentItem.questionRevision,
  action: "answer",
  optionId,
  idempotencyKey: randomUUID(),
  ...extra,
});
const attempts = async (userId) =>
  Number((await pool.query("SELECT count(*) FROM attempts WHERE user_id = $1", [userId])).rows[0].count);

describe("the view document (T10)", () => {
  it("stays within the size budget and is pinned by digest", () => {
    const raw = Buffer.byteLength(SESSION_APP_HTML);
    const gz = gzipSync(SESSION_APP_HTML, { level: 9 }).length;
    // 1.2.0 (the MCTL palette) raised the raw budget from 40,960 B: the growth is CSS and Prettier indentation, and
    // the gzip size, what a host actually transfers, went down. The gzip budget is unchanged. 1.9.0 raised it again,
    // from 45,056 B, for Practice all again; its gzip size stays far under the gzip budget.
    assert.ok(raw <= 46_080, `raw ${raw} B`);
    assert.ok(gz <= 12_288, `gzip ${gz} B`);
    assert.equal(sha(SESSION_APP_HTML), PUBLISHED[SESSION_APP_URI]);
  });

  it("is one self-contained file: no external reference, no network, no storage, no innerHTML", () => {
    assert.match(SESSION_APP_HTML, /^<!doctype html>/);
    assert.deepEqual(staticFindings(SESSION_APP_HTML), []);
    assert.equal((SESSION_APP_HTML.match(/<script>/gi) ?? []).length, 1);
  });

  it("the check can fail: the real scan catches a view that fetches, stores, sets markup or loads a resource", () => {
    for (const bad of [
      "fetch('x')",
      "el.innerHTML = 'x'",
      "localStorage.a",
      "<link rel=stylesheet>",
      "https://evil.test/",
      '<base href="//evil.test/">',
      '<meta http-equiv="refresh" content="0;url=//evil.test/">',
      '<video src="//evil.test/a.mp4"></video>',
      '<source src="//evil.test/a.mp4">',
      '<audio src="//evil.test/a.mp3"></audio>',
      "new Image()",
      'document.createElement("img")',
      // One sample per remaining pattern, each matching that pattern alone (no URL, no overlap).
      '<script src="x.js"></script>',
      "<img alt=x>",
      '<div data="//x"></div>',
      '@import "x.css";',
      'send("ui/message")',
    ]) {
      assert.notDeepEqual(staticFindings(`${SESSION_APP_HTML}\n${bad}`), [], bad);
    }
  });
});

for (const era of /** @type {const} */ (["legacy", "modern"])) {
  describe(`harness over the real service, ${era} era`, () => {
    it("lists the five #746 tools with strict schemas, hints and one linked view", async () => {
      const { harness } = setup();
      const client = await connect(era, harness, await newUser(pool));
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((t) => t.name).sort(), [...SESSION_TOOLS].sort());
      for (const tool of tools) {
        assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
        assert.equal(tool.inputSchema.oneOf, undefined, tool.name);
        assert.ok(
          !Object.keys(tool.inputSchema.properties ?? {}).some((k) => /user|learner|principal/i.test(k)),
          tool.name,
        );
      }
      const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
      assert.deepEqual(byName.academy_submit_answer._meta, { ui: { visibility: ["app"] } });
      assert.equal(byName.academy_get_session._meta?.ui?.resourceUri, SESSION_APP_URI);
      assert.deepEqual(
        tools.filter((t) => t._meta?.ui?.resourceUri).map((t) => t.name),
        ["academy_get_session"],
      );
      assert.equal(byName.academy_get_session.annotations?.readOnlyHint, true);
      assert.equal(byName.academy_session_results.annotations?.readOnlyHint, true);
      for (const name of ["academy_start_session", "academy_submit_answer", "academy_finish_session"]) {
        assert.equal(byName[name].annotations?.readOnlyHint, false, name);
        assert.equal(byName[name].annotations?.idempotentHint, true, name);
      }
      assert.equal(byName.academy_finish_session.annotations?.destructiveHint, true);
      assert.deepEqual(byName.academy_submit_answer.inputSchema.required.sort(), [
        "action",
        "expectedSessionVersion",
        "idempotencyKey",
        "questionId",
        "questionRevision",
        "sessionId",
      ]);
      await client.close();
    });

    it("serves the view with empty CSP allowlists, and no other resource", async () => {
      const { harness } = setup();
      const client = await connect(era, harness, await newUser(pool));
      const { resources } = await client.listResources();
      assert.deepEqual(
        resources.map((r) => [r.uri, r.mimeType]),
        [[SESSION_APP_URI, SESSION_APP_MIME]],
      );
      const [doc] = /** @type {any[]} */ ((await client.readResource({ uri: SESSION_APP_URI })).contents);
      assert.equal(doc.text, SESSION_APP_HTML);
      assert.deepEqual(doc._meta.ui, {
        prefersBorder: true,
        csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
      });
      await assert.rejects(client.readResource({ uri: "ui://academy/session/9.9.9" }));
      await client.close();
    });

    it("runs a session through MCP: start, get, answer, skip, finish, results", async () => {
      const { harness } = setup();
      const userId = await newUser(pool);
      const client = await connect(era, harness, userId);
      const started = await start(client);
      assert.equal(started.isError, undefined);
      assert.equal(started._meta?.[ANSWERABLE_KEY], true);
      const snap = started.structuredContent.snapshot;
      assert.equal(snap.status, "active");
      const got = await call(client, "academy_get_session", { sessionId: snap.sessionId });
      assert.deepEqual(got.structuredContent.snapshot, snap);
      assert.equal(got._meta?.[ANSWERABLE_KEY], true);
      assert.deepEqual(got._meta["ai.mctl.academy/course"], { id: "course-one", title: "Course One" });

      const answered = await call(client, "academy_submit_answer", submitArgs(snap));
      assert.equal(answered.isError, undefined);
      assert.equal(answered._meta?.[ANSWERABLE_KEY], true);
      assert.equal(answered.structuredContent.replayed, false);
      assert.equal(answered.structuredContent.feedback.questionId, snap.currentItem.questionId);
      const next = answered.structuredContent.snapshot;
      assert.equal(next.counts.answered, 1);
      assert.equal(await attempts(userId), 1);

      const skipped = await call(client, "academy_submit_answer", {
        ...submitArgs(next),
        action: "skip",
        optionId: undefined,
      });
      assert.deepEqual(Object.keys(skipped.structuredContent.feedback).sort(), [
        "position",
        "questionId",
        "status",
      ]);

      const live = skipped.structuredContent.snapshot;
      const results = await call(client, "academy_session_results", { sessionId: live.sessionId, limit: 2 });
      assert.equal(results._meta?.[ANSWERABLE_KEY], undefined);
      assert.equal(results.structuredContent.items.length, 2);
      assert.equal(results.structuredContent.nextCursor, 2);

      const ended = await call(client, "academy_finish_session", {
        sessionId: live.sessionId,
        expectedSessionVersion: live.sessionVersion,
      });
      assert.equal(ended.structuredContent.snapshot.status, "finished");
      assert.equal(ended.structuredContent.snapshot.finishedReason, "ended_by_learner");
      await client.close();
    });

    it("carries typed refusals, with the snapshot for the five codes and none for the rest", async () => {
      const { harness } = setup();
      const client = await connect(era, harness, await newUser(pool));
      const snap = (await start(client)).structuredContent.snapshot;
      const conflict = await call(client, "academy_submit_answer", {
        ...submitArgs(snap),
        expectedSessionVersion: 9,
      });
      assert.equal(conflict.isError, true);
      assert.equal(conflict.structuredContent.error.code, "version_conflict");
      assert.equal(conflict.structuredContent.snapshot.sessionId, snap.sessionId);
      assert.equal(conflict._meta?.[ANSWERABLE_KEY], true);
      const missing = await call(client, "academy_get_session", { courseId: "course-two" });
      assert.deepEqual(missing.structuredContent, { error: { code: "not_found" } });
      const both = await call(client, "academy_get_session", {
        courseId: "course-one",
        sessionId: randomUUID(),
      });
      assert.equal(both.structuredContent.error.code, "invalid_input");
      const mock = await call(client, "academy_get_session", { courseId: "course-one", mode: "mock_exam" });
      assert.equal(mock.structuredContent.error.code, "mode_not_available");
      await client.close();
    });

    it("takes the learner from the bearer only; a schema field or a foreign id selects nobody else", async () => {
      const { harness } = setup();
      const alice = await newUser(pool);
      const bob = await newUser(pool);
      const a = await connect(era, harness, alice);
      const b = await connect(era, harness, bob);
      const snap = (await start(a)).structuredContent.snapshot;
      const peek = await call(b, "academy_get_session", { sessionId: snap.sessionId });
      assert.equal(peek.structuredContent.error.code, "not_found");
      const poke = await call(b, "academy_submit_answer", submitArgs(snap));
      assert.equal(poke.structuredContent.error.code, "not_found");
      assert.equal(await attempts(alice), 0);
      assert.equal(await attempts(bob), 0);
      const withUser = await call(b, "academy_get_session", { courseId: "course-one", userId: alice }).catch(
        (e) => ({
          isError: true,
          thrown: String(e),
        }),
      );
      assert.equal(withUser.isError, true);
      assert.ok(!JSON.stringify(withUser).includes(snap.sessionId));
      await a.close();
      await b.close();
    });

    it("needs the bearer, like /mcp/me", async () => {
      const { harness } = setup();
      await assert.rejects(ERAS[era](harness.app, harness.url, undefined));
      await assert.rejects(ERAS[era](harness.app, harness.url, "not-a-harness-token"));
    });

    it("a mount without the write flag sends no answerable key at all", async () => {
      const { harness } = setup({ answerable: false });
      const client = await connect(era, harness, await newUser(pool));
      const started = await start(client);
      assert.equal(JSON.stringify(started._meta ?? {}).includes("answerable"), false);
      assert.equal(Object.hasOwn(started._meta ?? {}, ANSWERABLE_KEY), false);
      await client.close();
    });
  });
}

describe("T3: no function of the key before the answer", () => {
  /** The same questions; only the correct option of every question differs. */
  const bankA = syntheticBank(syntheticBundle({ correctOf: () => "a" }));
  const bankB = syntheticBank(syntheticBundle({ correctOf: () => "d" }));

  /** What is read before an answer, with the per-run ids and times replaced. */
  async function preAnswer(era, bank) {
    const { harness } = setup({ bank });
    const userId = await newUser(pool);
    const client = await connect(era, harness, userId);
    const out = [];
    const started = await start(client);
    const snap = started.structuredContent.snapshot;
    out.push(started);
    out.push(await call(client, "academy_get_session", { sessionId: snap.sessionId }));
    out.push(await call(client, "academy_get_session", { courseId: "course-one" }));
    const text = JSON.stringify(out)
      .replaceAll(snap.sessionId, "SID")
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "T");
    await client.close();
    return { text, snap, harness, userId };
  }

  for (const era of /** @type {const} */ (["legacy", "modern"])) {
    it(`two banks that differ only in the correct option read byte-identical results, ${era} era`, async () => {
      const a = await preAnswer(era, bankA);
      const b = await preAnswer(era, bankB);
      assert.equal(a.text, b.text);
      for (const leak of [
        "correctOptionId",
        "explanation",
        "Synthetic explanation",
        "Synthetic source",
        "Synthetic excerpt",
        "sources",
      ]) {
        assert.ok(!a.text.includes(leak), `pre-answer results carry ${leak}`);
      }
      assert.doesNotMatch(a.text, /correct\\?"\s*:\s*(true|false)/);
      // The banks really differ: after the answer the key shows, and it is not the same key.
      const keys = [];
      for (const [{ harness, snap }] of [[a], [b]]) {
        const client = await connect(
          era,
          harness,
          (await pool.query("SELECT user_id FROM academy_session WHERE id = $1", [snap.sessionId])).rows[0]
            .user_id,
        );
        const done = await call(client, "academy_submit_answer", submitArgs(snap, "b"));
        keys.push(done.structuredContent.feedback.correctOptionId);
        await client.close();
      }
      assert.deepEqual(keys, ["a", "d"]);
    });
  }
});

describe("T4: a retry after a lost answer is one attempt", () => {
  it("the same key and payload twice records one attempt and replays the answer", async () => {
    const { harness } = setup();
    const userId = await newUser(pool);
    const client = await connect("legacy", harness, userId);
    const snap = (await start(client)).structuredContent.snapshot;
    const args = submitArgs(snap, "c");
    const first = await call(client, "academy_submit_answer", args);
    const retried = await call(client, "academy_submit_answer", args);
    assert.equal(first.structuredContent.replayed, false);
    assert.equal(retried.structuredContent.replayed, true);
    assert.deepEqual(retried.structuredContent.feedback, first.structuredContent.feedback);
    assert.equal(await attempts(userId), 1);
    const rows = await pool.query(
      "SELECT count(*) FROM academy_session_item WHERE session_id = $1 AND attempt_id IS NOT NULL",
      [snap.sessionId],
    );
    assert.equal(Number(rows.rows[0].count), 1);
    // The same key with another choice is refused, and nothing more is written.
    const changed = await call(client, "academy_submit_answer", { ...args, optionId: "d" });
    assert.equal(changed.isError, true);
    assert.equal(await attempts(userId), 1);
    await client.close();
  });
});

describe("the harness changes nothing it was not asked to", () => {
  it("a harness result is never bank payload: every stem comes from the synthetic generator", async () => {
    const { harness } = setup();
    const client = await connect("legacy", harness, await newUser(pool));
    const snap = (await start(client)).structuredContent.snapshot;
    assert.match(snap.currentItem.stem, /^Which `widget-\d+` setting is synthetic number \d+\?$/);
    for (const o of snap.currentItem.options) assert.match(o.text, /^Synthetic option [a-d] of \d+$/);
    await client.close();
  });
});
