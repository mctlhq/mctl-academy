/**
 * Voice answers in practice (issue #971, owner decision D2-V of 2026-12-20; docs/mcp-voice-answer.md), over the real
 * personal router, the real bearer verifier on real token rows, the real session service and the real tables.
 * Synthetic questions only.
 *
 * For a learner listed in ACADEMY_MCP_VOICE_SUBMIT_USERS, academy_submit_answer is visible to the model, and get,
 * start and submit results carry the model's receipt, `answerReceipt`, in `structuredContent`. A submit with that
 * receipt may only answer, is idempotent, is refused on a stale version, and is counted with `via: "voice"` in its
 * timing line. For every other learner (the OpenAI reviewer's account included) the tool list and every answer are
 * what they were. Start and finish stay app-only either way.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { PILOT_TIMING_EVENT, RECEIPT_KEY } from "../server/academy/session/mcp-tools.mjs";
import {
  VOICE_RECEIPT_FIELD,
  voiceSubmitDescription,
  requireReceipt,
} from "../server/academy/session/mcp-write-tools.mjs";
import { VOICE_USERS_VAR } from "../server/academy/session/mcp-practice.mjs";
import { createViewReceipts } from "../server/academy/session/view-receipt.mjs";
import { SessionError } from "../server/academy/session/errors.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import { dumpAll } from "./helpers/mock-fixture.mjs";
import { succeeded } from "./helpers/session-result.mjs";
import {
  ALL,
  COURSE,
  ENDPOINT,
  RECEIPT_SECRET,
  account,
  consent,
  createWorld,
  issue,
} from "./helpers/mcp-write-fixture.mjs";
import { ERAS } from "./session-app/eras.mjs";
import { cleanSyntheticBanks } from "./session-app/synthetic-bank.mjs";

const START = "academy_start_session";
const SUBMIT = "academy_submit_answer";
const FINISH = "academy_finish_session";
const GET = "academy_get_session";

const call = (/** @type {any} */ client, /** @type {string} */ name, /** @type {any} */ args) =>
  client.callTool({ name, arguments: args });
const codeOf = (/** @type {any} */ r) => r.structuredContent?.error?.code;
const startArgs = () => ({ courseId: COURSE, idempotencyKey: randomUUID(), size: 3 });
/** The submit the model would send for what `r` shows, with the model's receipt of that same result. */
const voiceArgs = (/** @type {any} */ r, over = {}) => {
  const s = r.structuredContent.snapshot;
  return {
    sessionId: s.sessionId,
    expectedSessionVersion: s.sessionVersion,
    questionId: s.currentItem.questionId,
    questionRevision: s.currentItem.questionRevision,
    action: "answer",
    optionId: "a",
    idempotencyKey: randomUUID(),
    viewReceipt: r.structuredContent[VOICE_RECEIPT_FIELD],
    ...over,
  };
};
const timingLines = (/** @type {string[]} */ logs, from = 0) =>
  logs
    .slice(from)
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l))
    .filter((l) => l.event === PILOT_TIMING_EVENT);

// ---------------------------------------------------------------------------------------------- without a database

describe("voice receipts, without a database", () => {
  const NOW = new Date("2026-12-20T10:00:00.000Z");
  const bound = {
    userId: "u-1",
    clientId: "https://chatgpt.com/oauth/client.json",
    sessionId: "11111111-1111-4111-8111-111111111111",
    sessionVersion: 3,
    position: 2,
    questionRevision: "a".repeat(64),
  };
  const view = createViewReceipts({ secret: RECEIPT_SECRET, now: () => NOW });
  const voice = createViewReceipts({ secret: RECEIPT_SECRET, now: () => NOW, purpose: "voice" });

  // Control: derive both keys from the same HKDF info.
  test("a voice receipt never passes as a card's, and a card's never as a voice one", () => {
    assert.equal(voice.verify(voice.mint(bound), bound), true);
    assert.equal(view.verify(voice.mint(bound), bound), false);
    assert.equal(voice.verify(view.mint(bound), bound), false);
  });

  test("an unknown purpose is refused", () => {
    assert.throws(() =>
      createViewReceipts({ secret: RECEIPT_SECRET, purpose: /** @type {any} */ ("other") }),
    );
  });

  const session = { id: bound.sessionId };
  const items = [{ questionId: "q-aaaaaaaaaaaa", position: 2 }];
  const who = { userId: bound.userId, clientId: bound.clientId };
  const args = (/** @type {any} */ over) => ({
    questionId: "q-aaaaaaaaaaaa",
    expectedSessionVersion: 3,
    questionRevision: bound.questionRevision,
    action: "answer",
    optionId: "b",
    viewReceipt: voice.mint(bound),
    ...over,
  });
  const check = (/** @type {any} */ a, /** @type {any} */ voiceReceipts, onVoice = () => {}) =>
    requireReceipt({ receipts: view, bank: undefined, now: () => NOW, who, args: a, voiceReceipts, onVoice })(
      {
        session,
        items,
        replayed: false,
      },
    );

  // Control: drop the action check in requireReceipt.
  test("with a voice receipt only an answer with an option passes, and it is marked as voice", () => {
    let marked = 0;
    check(args({}), voice, () => (marked += 1));
    assert.equal(marked, 1);
    for (const [label, over] of /** @type {Array<[string, any]>} */ ([
      ["skip", { action: "skip", optionId: undefined }],
      ["answer without option", { optionId: undefined }],
    ])) {
      const a = args(over);
      if (a.optionId === undefined) delete a.optionId;
      assert.throws(
        () => check(a, voice),
        (err) => err instanceof SessionError && err.code === "invalid_input",
        label,
      );
    }
  });

  test("a card receipt is not marked as voice, even with voice on", () => {
    let marked = 0;
    check(args({ viewReceipt: view.mint(bound) }), voice, () => (marked += 1));
    assert.equal(marked, 0);
  });
});

// ------------------------------------------------------------------------------------------------ with a database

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
  test(name, { skip: SKIP, timeout: 60_000 }, fn);

/**
 * A learner with a consent, a token and a connected client.
 * @param {(user: string) => Record<string, string | undefined>} [envOf] the env overrides; by default the learner is
 *   the one listed for voice answers
 */
async function learnerWith(envOf = (user) => ({ [VOICE_USERS_VAR]: user })) {
  const user = await account(pool);
  await consent(pool, user, ALL);
  const bearer = await issue(pool, user, { scopes: ALL });
  const w = createWorld({ pool, user, env: envOf(user) });
  return { user, ...w, client: await ERAS.legacy(w.app, ENDPOINT, bearer) };
}
/** The tool list as a host sees it: name, description and `_meta` of each tool. @param {any} client */
const listed = async (client) =>
  (await client.listTools()).tools
    .map((/** @type {any} */ t) => ({ name: t.name, description: t.description, _meta: t._meta }))
    .sort((/** @type {any} */ a, /** @type {any} */ b) => a.name.localeCompare(b.name));

describe("voice answers in practice (#971, D2-V)", () => {
  // Control: drop the voiceMeta of academy_submit_answer in mcp-tools.mjs.
  it("for a listed learner, submit alone becomes visible to the model; start and finish stay app-only", async () => {
    const p = await learnerWith();
    const tools = Object.fromEntries(
      (await p.client.listTools()).tools.map((/** @type {any} */ t) => [t.name, t]),
    );
    assert.deepEqual(tools[SUBMIT]._meta.ui, { visibility: ["model", "app"] });
    assert.equal(tools[SUBMIT].description, voiceSubmitDescription(GET));
    assert.deepEqual(tools[START]._meta.ui, { visibility: ["app"] });
    assert.deepEqual(tools[FINISH]._meta.ui, { visibility: ["app"] });
    assert.match(tools[GET].description, /academy_submit_answer/);
    assert.ok(p.logs.includes(`[boot] ${VOICE_USERS_VAR}: ok`), p.logs.join("\n"));
  });

  // Controls: pick the voice server for every writer in mcp-me.mjs; mint the voice receipt for any answerable caller.
  it("a learner who is not listed (the reviewer's account, say) sees the same tools and answers as with no list", async () => {
    const plain = await learnerWith(() => ({}));
    const other = await learnerWith(() => ({ [VOICE_USERS_VAR]: "someone-else" }));
    assert.deepEqual(
      await listed(other.client),
      await listed(plain.client),
      "the same tool list, byte for byte",
    );
    const started = await call(other.client, START, startArgs());
    assert.deepEqual(Object.keys(started.structuredContent).sort(), ["resumed", "snapshot"]);
    const got = await call(other.client, GET, { sessionId: started.structuredContent.snapshot.sessionId });
    assert.equal(VOICE_RECEIPT_FIELD in got.structuredContent, false);
  });

  it("an invalid list is no one", async () => {
    const p = await learnerWith((user) => ({ [VOICE_USERS_VAR]: `${user},` }));
    const tools = Object.fromEntries(
      (await p.client.listTools()).tools.map((/** @type {any} */ t) => [t.name, t]),
    );
    assert.deepEqual(tools[SUBMIT]._meta.ui, { visibility: ["app"] });
    assert.ok(p.logs.includes(`[boot] ${VOICE_USERS_VAR}: invalid`), p.logs.join("\n"));
  });

  // Control: mint the voice receipt with no list.
  it("with no list nothing changes: app-only submit, no model receipt", async () => {
    const p = await learnerWith(() => ({}));
    const tools = Object.fromEntries(
      (await p.client.listTools()).tools.map((/** @type {any} */ t) => [t.name, t]),
    );
    assert.deepEqual(tools[SUBMIT]._meta.ui, { visibility: ["app"] });
    assert.doesNotMatch(tools[GET].description, /academy_submit_answer/);
    const started = await call(p.client, START, startArgs());
    assert.deepEqual(Object.keys(started.structuredContent).sort(), ["resumed", "snapshot"]);
    const got = await call(p.client, GET, { sessionId: started.structuredContent.snapshot.sessionId });
    assert.equal(VOICE_RECEIPT_FIELD in got.structuredContent, false);
  });

  it("the list without the write phase is ignored, with a boot warning", async () => {
    const p = await learnerWith((user) => ({
      [VOICE_USERS_VAR]: user,
      ACADEMY_MCP_SESSION_WRITE: undefined,
    }));
    assert.ok(
      p.logs.some((l) => l.includes(`${VOICE_USERS_VAR} ignored`)),
      p.logs.join("\n"),
    );
    const names = (await p.client.listTools()).tools.map((/** @type {any} */ t) => t.name);
    assert.equal(names.includes(SUBMIT), false);
  });

  // Controls: keep the card's receipt as the only one accepted; drop `via` from the timing line.
  it("the model answers from get_session, gets feedback and the next question, and is counted as voice", async () => {
    const p = await learnerWith();
    const started = await call(p.client, START, startArgs());
    const sessionId = started.structuredContent.snapshot.sessionId;
    const got = await call(p.client, GET, { sessionId });
    assert.equal(typeof got.structuredContent[VOICE_RECEIPT_FIELD], "string");
    assert.notEqual(got.structuredContent[VOICE_RECEIPT_FIELD], got._meta[RECEIPT_KEY]);

    const from = p.logs.length;
    const first = await call(p.client, SUBMIT, voiceArgs(got));
    assert.ok(succeeded(first), JSON.stringify(first));
    const fb = first.structuredContent.feedback;
    assert.equal(fb.selectedOptionId, "a");
    assert.equal(typeof fb.correctOptionId, "string");
    for (const s of fb.sources ?? []) assert.deepEqual(Object.keys(s).sort(), ["title", "url"], "no excerpt");
    assert.equal(first.structuredContent.snapshot.counts.answered, 1);
    assert.equal(
      typeof first.structuredContent[VOICE_RECEIPT_FIELD],
      "string",
      "a receipt for the next question",
    );
    const [line] = timingLines(p.logs, from);
    assert.deepEqual([line.tool, line.outcome, line.via], [SUBMIT, "ok", "voice"]);

    // The next question straight from the submit's own answer.
    const second = await call(p.client, SUBMIT, voiceArgs(first, { optionId: "b" }));
    assert.ok(succeeded(second), JSON.stringify(second));
    assert.equal(second.structuredContent.snapshot.counts.answered, 2);

    // The card's path is unchanged and is not counted as voice.
    const from2 = p.logs.length;
    const card = await call(p.client, SUBMIT, {
      ...voiceArgs(second),
      viewReceipt: second._meta[RECEIPT_KEY],
    });
    assert.ok(succeeded(card), JSON.stringify(card));
    const [cardLine] = timingLines(p.logs, from2);
    assert.equal(cardLine.via, undefined);
  });

  // Control: drop the idempotency key from the action hash.
  it("a retried voice answer is recorded once", async () => {
    const p = await learnerWith();
    const started = await call(p.client, START, startArgs());
    const got = await call(p.client, GET, { sessionId: started.structuredContent.snapshot.sessionId });
    const args = voiceArgs(got);
    const first = await call(p.client, SUBMIT, args);
    const again = await call(p.client, SUBMIT, args);
    assert.equal(first.structuredContent.replayed, false);
    assert.equal(again.structuredContent.replayed, true);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM attempts WHERE user_id = $1`, [p.user]);
    assert.equal(rows[0].n, 1);
  });

  it("the model cannot skip, and a refused voice skip writes nothing", async () => {
    const p = await learnerWith();
    const started = await call(p.client, START, startArgs());
    const got = await call(p.client, GET, { sessionId: started.structuredContent.snapshot.sessionId });
    const args = voiceArgs(got, { action: "skip" });
    delete (/** @type {any} */ (args).optionId);
    const before = await dumpAll(pool, p.user);
    const r = await call(p.client, SUBMIT, args);
    assert.equal(codeOf(r), "invalid_input", JSON.stringify(r));
    assert.deepEqual(await dumpAll(pool, p.user), before);
  });

  it("a voice answer on a version that has moved on is refused and writes nothing", async () => {
    const p = await learnerWith();
    const started = await call(p.client, START, startArgs());
    const got = await call(p.client, GET, { sessionId: started.structuredContent.snapshot.sessionId });
    const answered = await call(p.client, SUBMIT, voiceArgs(got));
    assert.ok(succeeded(answered));
    const before = await dumpAll(pool, p.user);
    // The old result's receipt and version, with a new key: the learner's answer no longer fits the card on screen.
    const stale = await call(p.client, SUBMIT, voiceArgs(got, { optionId: "c" }));
    assert.ok(["version_conflict", "stale_item"].includes(codeOf(stale)), JSON.stringify(stale));
    assert.deepEqual(await dumpAll(pool, p.user), before);
  });

  it("a voice receipt of another learner does not pass", async () => {
    const a = await learnerWith();
    const b = await learnerWith();
    const startedA = await call(a.client, START, startArgs());
    const gotA = await call(a.client, GET, { sessionId: startedA.structuredContent.snapshot.sessionId });
    const startedB = await call(b.client, START, startArgs());
    const gotB = await call(b.client, GET, { sessionId: startedB.structuredContent.snapshot.sessionId });
    const before = await dumpAll(pool, b.user);
    const r = await call(
      b.client,
      SUBMIT,
      voiceArgs(gotB, { viewReceipt: gotA.structuredContent[VOICE_RECEIPT_FIELD] }),
    );
    assert.equal(codeOf(r), "stale_item", JSON.stringify(r));
    assert.deepEqual(await dumpAll(pool, b.user), before);
  });
});
