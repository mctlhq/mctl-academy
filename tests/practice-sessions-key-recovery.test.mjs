import "./helpers/client-dist-fixture.mjs";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

/**
 * T12 of issue #707, slice 2a: key recovery over the web routes. Two bundles that differ in nothing but which
 * option of each question is correct (same ids, texts, option order and shuffle), each creating and serving its
 * own sessions: every body, header, error and log line a route sends before an answer is byte-identical, with
 * the session id and the clock pinned. Then the content change of "Content change" and AM-9: one stored session
 * served by a bundle whose keys differ is read exactly as if the item had been removed, and two serving bundles
 * whose keys differ from the stored one and from each other answer alike.
 *
 * It must fail if `correct` is added to the public revision, or if `bank_version` (a function of the keys, the
 * bundle's manifest hash) is sent: see the reverted controls in the slice report. An answer is NOT part of the
 * comparison: feedback after an answer says what is correct, by design.
 *
 * The database is a throwaway one, migrated by the app's own boot; the file skips without one, and throws under
 * CI (helpers/oauth-db.mjs).
 */
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
delete process.env.ACADEMY_SESSIONS;
delete process.env.ACADEMY_MCP;
process.env.PUBLIC_BASE_URL = "http://localhost:8080";

const { BUNDLE, FIXTURE_CATALOG, KEY_OF, bankOf, cleanBanks, clockAt, key, lcg } =
  await import("./helpers/session-fixture.mjs");
const { errorHandler } = await import("../server/app.mjs");
const { auth } = await import("../server/auth.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");
const { createSessionService } = await import("../server/academy/session/service.mjs");
const { captureConsole, get, post, probeApp } = await import("./helpers/practice-sessions-probe.mjs");

const SKIP = db.skip ?? false;
/** @type {pg.Pool} */
let pool;
before(async () => {
  if (SKIP) return;
  pool = new pg.Pool({ connectionString: db.url, max: 12 });
  pool.on("error", () => {});
});
after(async () => {
  await pool?.end();
  await db.drop();
  cleanBanks();
});
const it = (name, fn) =>
  test(name, { skip: SKIP }, async () => {
    await pool.query(`TRUNCATE academy_session, academy_session_quota CASCADE`);
    await fn();
  });

const CATALOG = [{ ...FIXTURE_CATALOG[0], publishedQuestionCount: 6 }, FIXTURE_CATALOG[1]];
const LETTERS = ["a", "b", "c", "d"];
/** The fixture bundle with the correct option of every question moved `n` letters on. */
const rotated = (/** @type {number} */ n) =>
  BUNDLE().map((q) => {
    const at = LETTERS.indexOf(/** @type {any} */ (KEY_OF)[q.id]);
    return { ...q, options: q.options.map((o) => ({ ...o, correct: o.id === LETTERS[(at + n) % 4] })) };
  });
const bankA = bankOf(BUNDLE(), CATALOG);
const bankB = bankOf(rotated(1), CATALOG);
const bankC = bankOf(rotated(2), CATALOG);
const IDS = BUNDLE().map((q) => q.id);

const realUser = async (/** @type {Headers} */ headers) =>
  (await auth.api.getSession({ headers }))?.user ?? null;
const clock = clockAt();
const serviceOf = (/** @type {any} */ bank, over = {}) =>
  createSessionService({ pool, bank, now: clock.now, random: lcg(7), ...over });
const appOf = (/** @type {any} */ bank, over = {}) =>
  probeApp({ service: serviceOf(bank), getUser: realUser, errorHandler, ...over });
/** Fixed keys, the same in every run. */
const k = (/** @type {number} */ n) => key(50000 + n);
const FIXED_IP = "203.0.113.201";

/** Strips what the run pins: the session id, and the clock reading of an error log's `ms`. */
function pinned(/** @type {string} */ text, /** @type {string[]} */ sessionIds) {
  let out = text;
  for (const id of sessionIds) out = out.split(id).join("<SID>");
  return out.replace(/"ms":\d+/g, '"ms":0');
}

/**
 * The pre-answer script of every route, for one learner on one app: each response is recorded as status, body
 * and every header, the error log and the console are recorded beside them. No request of it names an answer.
 */
async function script(/** @type {any} */ bank) {
  const { app, logs, limiterLogs } = appOf(bank);
  const me = await authedUser({ githubLogin: `t12-${Math.random().toString(36).slice(2)}` });
  const other = await authedUser({ githubLogin: `t12-other-${Math.random().toString(36).slice(2)}` });
  const o = { cookie: me.cookie, ip: FIXED_IP };
  /** @type {{ step: string, status: number, text: string, headers: any }[]} */
  const record = [];
  const ids = new Set();
  const step = async (/** @type {string} */ name, /** @type {Promise<any>} */ pending) => {
    const res = await pending;
    if (res.status === 200 && res.text.includes('"sessionId"')) {
      const sessionId = /"sessionId":"([0-9a-f-]{36})"/.exec(res.text)?.[1];
      if (sessionId) ids.add(sessionId);
    }
    record.push({ step: name, status: res.status, text: res.text, headers: res.headers });
    return res;
  };
  const console_ = await captureConsole(async () => {
    const started = await step(
      "start",
      post(app, "start", { idempotencyKey: k(1), courseId: "course-one", size: 6, filter: "all" }, o),
    );
    const snap = started.json().snapshot;
    const cur = snap.currentItem;
    await step(
      "start resumed",
      post(app, "start", { idempotencyKey: k(2), courseId: "course-one", size: 6, filter: "all" }, o),
    );
    await step(
      "start replayed",
      post(app, "start", { idempotencyKey: k(1), courseId: "course-one", size: 6, filter: "all" }, o),
    );
    await step(
      "start with another payload",
      post(app, "start", { idempotencyKey: k(1), courseId: "course-one", size: 3 }, o),
    );
    await step(
      "start mock_exam",
      post(app, "start", { idempotencyKey: k(3), courseId: "course-one", mode: "mock_exam" }, o),
    );
    await step("start unknown course", post(app, "start", { idempotencyKey: k(4), courseId: "no-such" }, o));
    await step("start invalid", post(app, "start", { idempotencyKey: "x", courseId: "course-one" }, o));
    await step("get by course", get(app, "session", { courseId: "course-one" }, o));
    await step("get by id", get(app, "session", { sessionId: snap.sessionId }, o));
    await step("get mock_exam", get(app, "session", { courseId: "course-one", mode: "mock_exam" }, o));
    await step("get none", get(app, "session", { courseId: "course-two" }, o));
    await step("results", get(app, "results", { sessionId: snap.sessionId }, o));
    await step("results page", get(app, "results", { sessionId: snap.sessionId, cursor: 2, limit: 3 }, o));
    await step("results past the end", get(app, "results", { sessionId: snap.sessionId, cursor: 9 }, o));
    await step("results invalid", get(app, "results", { sessionId: snap.sessionId, limit: 11 }, o));
    const submit = (/** @type {any} */ over) =>
      post(
        app,
        "submit",
        {
          sessionId: snap.sessionId,
          expectedSessionVersion: 1,
          questionId: cur.questionId,
          questionRevision: cur.questionRevision,
          action: "skip",
          idempotencyKey: k(10),
          ...over,
        },
        o,
      );
    await step("submit stale revision", submit({ questionRevision: "0".repeat(64), idempotencyKey: k(11) }));
    await step("submit version conflict", submit({ expectedSessionVersion: 9, idempotencyKey: k(12) }));
    await step("submit unknown option", submit({ action: "answer", optionId: "z", idempotencyKey: k(13) }));
    await step("submit not the current item", submit({ questionId: IDS[5], idempotencyKey: k(14) }));
    await step("submit not an item", submit({ questionId: "q-nowhere", idempotencyKey: k(15) }));
    await step("submit invalid", submit({ action: "answer", idempotencyKey: k(16) }));
    await step("submit skip", submit({}));
    await step("submit skip replayed", submit({}));
    await step("submit idempotency conflict", submit({ questionId: IDS[1] }));
    await step("get after the skip", get(app, "session", { sessionId: snap.sessionId }, o));
    await step("results after the skip", get(app, "results", { sessionId: snap.sessionId }, o));
    // A stranger: not_found, whichever route and whatever the item.
    const s = { cookie: other.cookie, ip: FIXED_IP };
    await step("foreign get", get(app, "session", { sessionId: snap.sessionId }, s));
    await step("foreign results", get(app, "results", { sessionId: snap.sessionId }, s));
    await step(
      "foreign submit",
      post(
        app,
        "submit",
        {
          sessionId: snap.sessionId,
          expectedSessionVersion: 1,
          questionId: cur.questionId,
          questionRevision: cur.questionRevision,
          action: "skip",
          idempotencyKey: k(21),
        },
        s,
      ),
    );
    await step(
      "foreign finish",
      post(app, "finish", { sessionId: snap.sessionId, expectedSessionVersion: 1 }, s),
    );
    // The refusals of the adapter itself.
    await step("no session", get(app, "session", { courseId: "course-one" }, { ip: FIXED_IP }));
    await step(
      "cross-origin",
      post(
        app,
        "finish",
        { sessionId: snap.sessionId, expectedSessionVersion: 1 },
        { ...o, origin: "https://evil.example" },
      ),
    );
    await step(
      "oversized",
      post(app, "finish", { sessionId: snap.sessionId, expectedSessionVersion: 1, pad: "x".repeat(9000) }, o),
    );
    // The end of the session, before any answer.
    await step(
      "finish version conflict",
      post(app, "finish", { sessionId: snap.sessionId, expectedSessionVersion: 1 }, o),
    );
    await step("finish", post(app, "finish", { sessionId: snap.sessionId, expectedSessionVersion: 2 }, o));
    await step("submit after finish", submit({ expectedSessionVersion: 3, idempotencyKey: k(30) }));
    await step(
      "finish again",
      post(app, "finish", { sessionId: snap.sessionId, expectedSessionVersion: 3 }, o),
    );
    await step("get finished", get(app, "session", { sessionId: snap.sessionId }, o));
    await step("results finished", get(app, "results", { sessionId: snap.sessionId, limit: 2 }, o));
  });
  // The 429 of both limits, on a router of its own.
  const limited = appOf(bank, { limits: { learnerMax: 0 } });
  await step("learner limit", get(limited.app, "session", { courseId: "course-one" }, o));
  const flooded = appOf(bank, { limits: { ipMax: 0 } });
  await step("address limit", get(flooded.app, "session", { courseId: "course-one" }, o));
  const idList = [...ids];
  const lines = [
    ...logs,
    ...limiterLogs,
    ...limited.logs,
    ...limited.limiterLogs,
    ...flooded.logs,
    ...flooded.limiterLogs,
    ...console_,
  ];
  return {
    record: record.map((r) => ({
      ...r,
      text: pinned(r.text, idList),
      headers: JSON.parse(pinned(JSON.stringify(r.headers), idList)),
    })),
    lines: lines.map((l) => pinned(l, idList)),
    ids: idList,
  };
}

it("the fixture is what T12 needs: the bundles differ only in the keys, so only the keyed values differ", () => {
  for (const id of IDS) {
    const a = bankA.getQuestion(id);
    const b = bankB.getQuestion(id);
    const c = bankC.getQuestion(id);
    assert.equal(
      a.questionRevision,
      b.questionRevision,
      `${id}: the public revision is not a function of the key`,
    );
    assert.equal(a.questionRevision, c.questionRevision);
    assert.notEqual(a.contentMac, b.contentMac, `${id}: the keyed MAC is`);
    assert.notEqual(b.contentMac, c.contentMac);
    assert.notEqual(
      a.question.options.find((/** @type {any} */ o) => o.correct).id,
      b.question.options.find((/** @type {any} */ o) => o.correct).id,
    );
    const strip = (/** @type {any} */ e) =>
      e.question.options.map((/** @type {any} */ o) => ({ ...o, correct: null }));
    assert.deepEqual(strip(a), strip(b), "nothing but `correct` differs");
  }
  assert.notEqual(bankA.bankVersion, bankB.bankVersion, "the bundle's manifest hash covers the keys");
});

it("every pre-answer body, header, error and log line of every route is byte-identical for two bundles that differ only in the key", async () => {
  const a = await script(bankA);
  const b = await script(bankB);
  assert.equal(a.record.length, b.record.length);
  // Something was recorded for each class of answer: the comparison has teeth.
  const statuses = new Set(a.record.map((r) => r.status));
  for (const s of [200, 400, 401, 403, 404, 409, 429])
    assert.ok(statuses.has(s), `the script reaches a ${s}`);
  const codes = new Set(a.record.map((r) => /"error":"([a-z_]+)"/.exec(r.text)?.[1]).filter(Boolean));
  for (const c of [
    "version_conflict",
    "stale_item",
    "session_finished",
    "unknown_option",
    "idempotency_conflict",
    "mode_not_available",
    "invalid_input",
    "not_found",
  ]) {
    assert.ok(codes.has(c), `the script reaches ${c}`);
  }
  assert.ok(a.lines.length > 0, "the error log lines are part of the comparison");
  for (const [i, ra] of a.record.entries()) {
    const rb = b.record[i];
    assert.equal(ra.step, rb.step);
    assert.equal(rb.status, ra.status, ra.step);
    assert.equal(rb.text, ra.text, `${ra.step}: body`);
    assert.deepEqual(rb.headers, ra.headers, `${ra.step}: headers`);
  }
  assert.deepEqual(b.lines, a.lines, "log lines");
  // A third bundle, rotated twice, is no different either.
  const c = await script(bankC);
  assert.deepEqual(c.record, a.record);
  assert.deepEqual(c.lines, a.lines);
});

it("nothing the routes send holds the key: no `correct`, no explanation, no source, no bank version, before an answer", async () => {
  const run = await script(bankA);
  const body = JSON.stringify(run.record.map((r) => r.text));
  for (const word of [
    'correct":true',
    'correct":false',
    "EXPLAIN",
    "EXCERPT",
    "SRC-TITLE",
    "example.test",
    bankA.bankVersion,
    "bank_version",
    "bankVersion",
    "content_mac",
    "contentMac",
  ]) {
    assert.ok(!body.includes(word), `a body holds ${word}`);
  }
  // The only `correct` of a pre-answer body is the count of correct answers, which is zero.
  for (const r of run.record) {
    for (const [, m] of r.text.matchAll(/"correct":([^,}]+)/g)) assert.equal(m, "0", `${r.step}: ${m}`);
  }
});

// ============================================================================ the content change

/** The same session, created by bank A, on a learner of its own: what a serving bank is asked about it. */
async function storedBy(/** @type {any} */ bankStored, /** @type {boolean} */ withSkip = false) {
  const me = await authedUser({ githubLogin: `t12c-${Math.random().toString(36).slice(2)}` });
  const svc = serviceOf(bankStored);
  const started = await svc.start(me.userId, {
    idempotencyKey: k(Math.floor(Math.random() * 1e6) + 100),
    courseId: "course-one",
    size: 6,
    filter: "all",
  });
  if (withSkip) {
    const cur = started.snapshot.currentItem;
    await svc.submit(me.userId, {
      sessionId: started.snapshot.sessionId,
      expectedSessionVersion: 1,
      questionId: cur.questionId,
      questionRevision: cur.questionRevision,
      action: "skip",
      idempotencyKey: k(Math.floor(Math.random() * 1e6) + 100),
    });
  }
  return { me, sessionId: started.snapshot.sessionId, snapshot: started.snapshot };
}

/** What a serving bank answers about a stored session, request by request; reads, refused writes, then the finish. */
async function served(/** @type {any} */ serving, /** @type {any} */ stored) {
  const { app, logs } = appOf(serving);
  const o = { cookie: stored.me.cookie, ip: FIXED_IP };
  const out = [];
  const step = async (/** @type {string} */ name, /** @type {Promise<any>} */ p) => {
    const r = await p;
    out.push({ step: name, status: r.status, text: pinned(r.text, [stored.sessionId]), headers: r.headers });
    return r;
  };
  const lines = await captureConsole(async () => {
    const first = await step("get by id", get(app, "session", { sessionId: stored.sessionId }, o));
    await step("get by course", get(app, "session", { courseId: "course-one" }, o));
    await step("results", get(app, "results", { sessionId: stored.sessionId }, o));
    await step("results page", get(app, "results", { sessionId: stored.sessionId, cursor: 3, limit: 2 }, o));
    // A submit that names each item: a refusal at version 1 for the items that are changed or not current, with the snapshot.
    const version = first.json().snapshot.sessionVersion;
    for (const [n, questionId] of IDS.entries()) {
      await step(
        `submit on item ${n}`,
        post(
          app,
          "submit",
          {
            sessionId: stored.sessionId,
            expectedSessionVersion: version + 5,
            questionId,
            questionRevision: "0".repeat(64),
            action: "skip",
            idempotencyKey: k(900 + n),
          },
          o,
        ),
      );
    }
    for (const [n, questionId] of IDS.entries()) {
      // The right version, a stale revision: judged by what questionId names.
      await step(
        `submit on item ${n} at the version`,
        post(
          app,
          "submit",
          {
            sessionId: stored.sessionId,
            expectedSessionVersion: version,
            questionId,
            questionRevision: "0".repeat(64),
            action: "answer",
            optionId: "z",
            idempotencyKey: k(950 + n),
          },
          o,
        ),
      );
    }
    await step(
      "finish",
      post(app, "finish", { sessionId: stored.sessionId, expectedSessionVersion: version }, o),
    );
    await step("get finished", get(app, "session", { sessionId: stored.sessionId }, o));
    await step("results finished", get(app, "results", { sessionId: stored.sessionId }, o));
  });
  return { out, lines: [...logs, ...lines].map((l) => pinned(l, [stored.sessionId])) };
}
const same = (/** @type {any} */ x, /** @type {any} */ y, /** @type {string} */ label) => {
  assert.equal(x.out.length, y.out.length, label);
  for (const [i, a] of x.out.entries()) {
    assert.equal(y.out[i].status, a.status, `${label}: ${a.step}`);
    assert.equal(y.out[i].text, a.text, `${label}: ${a.step}: body`);
    assert.deepEqual(y.out[i].headers, a.headers, `${label}: ${a.step}: headers`);
  }
  assert.deepEqual(y.lines, x.lines, `${label}: log lines`);
};

/** A bank with the given questions removed from the bundle. */
const without = (/** @type {string[]} */ ...ids) =>
  bankOf(
    BUNDLE().filter((q) => !ids.includes(q.id)),
    CATALOG,
  );
/** A bank in which only the keys of the given questions moved. */
const rekeyed = (/** @type {string[]} */ ...ids) =>
  bankOf(
    BUNDLE().map((q) => {
      if (!ids.includes(q.id)) return q;
      const at = LETTERS.indexOf(/** @type {any} */ (KEY_OF)[q.id]);
      return { ...q, options: q.options.map((o) => ({ ...o, correct: o.id === LETTERS[(at + 1) % 4] })) };
    }),
    CATALOG,
  );

it("a pending item whose key alone differs reads exactly as a removed one, on every route", async () => {
  // The session, as bank A stored it. Its items in the order bank A gave (the shuffle is fixed).
  const order = (await storedBy(bankA)).snapshot;
  const first = order.currentItem.questionId;
  for (const [label, changed] of /** @type {[string, string[]][]} */ ([
    ["the first item", [first]],
    ["two items", [first, IDS.find((x) => x !== first)]],
    ["every item", IDS],
  ])) {
    const viaKey = await served(rekeyed(...changed), await storedBy(bankA));
    const viaRemoval = await served(without(...changed), await storedBy(bankA));
    same(viaKey, viaRemoval, label);
    // The control that has teeth: an item left unchanged does read differently from a removed one.
    if (changed.length < IDS.length) {
      const untouched = await served(bankA, await storedBy(bankA));
      assert.notEqual(
        untouched.out[0].text,
        viaRemoval.out[0].text,
        `${label}: a changed item is visible as such`,
      );
    }
  }
});

it("a skipped item whose key alone differs reads exactly as a removed one", async () => {
  const first = (await storedBy(bankA)).snapshot.currentItem.questionId;
  const viaKey = await served(rekeyed(first), await storedBy(bankA, true));
  const viaRemoval = await served(without(first), await storedBy(bankA, true));
  same(viaKey, viaRemoval, "skipped item");
  // The skipped item is reported as changed, with no `correct`.
  assert.match(
    viaKey.out.find((r) => r.step === "results").text,
    new RegExp(`"questionId":"${first}","status":"skipped","contentChanged":true`),
  );
});

it("two serving bundles whose keys differ from the stored one and from each other answer byte-identically", async () => {
  const viaB = await served(bankB, await storedBy(bankA));
  const viaC = await served(bankC, await storedBy(bankA));
  same(viaB, viaC, "B against C");
  // And as if every question were gone.
  same(viaB, await served(without(...IDS), await storedBy(bankA)), "B against a bundle with no question");
  // With one skipped item and some changed: the same.
  const first = (await storedBy(bankA)).snapshot.currentItem.questionId;
  same(
    await served(bankB, await storedBy(bankA, true)),
    await served(bankC, await storedBy(bankA, true)),
    "B against C, one skipped",
  );
  assert.ok(first);
});

it("each bundle creates and serves its own sessions: a session of bank B is unchanged for bank B and answers as bank A's does for bank A", async () => {
  const forA = await served(bankA, await storedBy(bankA));
  const forB = await served(bankB, await storedBy(bankB));
  same(forA, forB, "own sessions");
});
