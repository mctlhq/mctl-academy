/**
 * The three app-only write tools of /mcp/me (issue #746, PR5), over the real personal router, the real bearer verifier
 * on real token rows, the real session service and the real tables. Synthetic questions only.
 *
 * Covered, with the control each test names: the write rows of T1, T2, T3, T4, T10, T11 and T15; T8 (the consent lock
 * and the token re-read), T9 (the view receipt), T12 and T13 (writes), and the step-up for `academy:practice.write`.
 * The revocation through the provider's own /oauth2/revoke, and the wiring of server/app.mjs, are
 * tests/session-mcp-write-app.test.mjs.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { hashBearer, tokenRowIsLive } from "../server/academy/bearer.mjs";
import { clearLearnerHistory } from "../server/academy/session/erasure.mjs";
import {
  ANSWERABLE_KEY,
  COURSE_KEY,
  LEARNER_LIMIT,
  OUTDATED_SESSION_CONTENT,
  PILOT_TOOLS,
  RECEIPT_KEY,
  WRITE_TOOLS,
} from "../server/academy/session/mcp-tools.mjs";
import {
  WRITE_REQUIRED_SCOPES,
  WriteNotAuthorized,
  createWriteAuthorizer,
  projectFeedbackForMcp,
} from "../server/academy/session/mcp-write-tools.mjs";
import { SESSION_APP_URI } from "../server/academy/session/session-widget.mjs";
import { RECEIPT_TTL_MS, createViewReceipts } from "../server/academy/session/view-receipt.mjs";
import { revokePair } from "../server/academy/oauth-revoke.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import { dumpAll, startMock } from "./helpers/mock-fixture.mjs";
import { isErrorFor, readsSession, succeeded } from "./helpers/session-result.mjs";
import { lockTools, settle } from "./helpers/session-locks.mjs";
import {
  ALL,
  BASE,
  BASELINE,
  CHATGPT,
  COURSE,
  ENDPOINT,
  OPEN,
  READ,
  RECEIPT_SECRET,
  WRITE,
  account,
  consent,
  createWorld,
  interposedPool,
  issue,
  pausedAt,
} from "./helpers/mcp-write-fixture.mjs";
import { ERAS, appFetch } from "./session-app/eras.mjs";
import { cleanSyntheticBanks, syntheticBank, syntheticBundle } from "./session-app/synthetic-bank.mjs";

const db = await createThrowawayDb();
const SKIP = db.skip ?? false;
const SERVICE_APP = "pr5-service";
/** @type {pg.Pool} */
let pool;
/** The session service's own connections, so that a test can tell what they are waiting for. @type {pg.Pool} */
let servicePool;
before(async () => {
  if (SKIP) return;
  await migrateMain(db.url, "up");
  pool = new pg.Pool({ connectionString: db.url, max: 8 });
  servicePool = new pg.Pool({ connectionString: db.url, max: 4, application_name: SERVICE_APP });
});
after(async () => {
  await pool?.end();
  await servicePool?.end();
  await db.drop();
  cleanSyntheticBanks();
});
const it = (/** @type {string} */ name, /** @type {() => Promise<void> | void} */ fn) =>
  test(name, { skip: SKIP, timeout: 60_000 }, fn);
const ERA_NAMES = /** @type {const} */ (["legacy", "modern"]);

const START = "academy_start_session";
const SUBMIT = "academy_submit_answer";
const FINISH = "academy_finish_session";
const GET = "academy_get_session";
const RESULTS = "academy_session_results";
const STEP_UP = /403|insufficient.scope/i;
const READ_SCOPES = [...BASELINE, READ];

const call = (/** @type {any} */ client, /** @type {string} */ name, /** @type {any} */ args) =>
  client.callTool({ name, arguments: args });
/** The result of a call, or `{ thrown }` with the transport's error. @returns {Promise<any>} */
const attempt = (/** @type {Promise<any>} */ p) =>
  p.then(
    (x) => x,
    (err) => ({ thrown: String(err?.message ?? err) }),
  );
const codeOf = (/** @type {any} */ r) => r.structuredContent?.error?.code;
const text = (/** @type {any} */ r) => r.content?.[0]?.text ?? "";
const namesOf = (/** @type {any} */ listed) =>
  (listed.tools ?? []).map((/** @type {any} */ t) => t.name).sort();
/** A call answered as one of a tool that does not exist, or refused on its schema: no code of the handler. */
const unserved = (/** @type {any} */ r) =>
  r.thrown !== undefined || (r.isError === true && codeOf(r) === undefined);
const startArgs = (over = {}) => ({ courseId: COURSE, idempotencyKey: randomUUID(), size: 3, ...over });
/** The submit a card would send for what `r` shows, with the receipt of that same result. */
const submitArgs = (/** @type {any} */ r, over = {}) => {
  const s = r.structuredContent.snapshot;
  return {
    sessionId: s.sessionId,
    expectedSessionVersion: s.sessionVersion,
    questionId: s.currentItem.questionId,
    questionRevision: s.currentItem.questionRevision,
    action: "answer",
    optionId: "a",
    idempotencyKey: randomUUID(),
    viewReceipt: r._meta[RECEIPT_KEY],
    ...over,
  };
};
/**
 * A refused write: its code, and that no row of the learner moved.
 * @param {string} user @param {() => Promise<any>} run @param {string} code @param {string} [label]
 */
async function refusesWithoutWriting(user, run, code, label = code) {
  const earlier = await dumpAll(pool, user);
  const r = await run();
  assert.equal(r.isError, isErrorFor(code), `${label}: ${JSON.stringify(r)}`);
  assert.equal(codeOf(r), code, `${label}: ${JSON.stringify(r)}`);
  assert.deepEqual(await dumpAll(pool, user), earlier, `${label}: nothing is written`);
  return r;
}

/** A pilot account with a consent, a token, a world and a connected client. @param {any} [o] */
async function pilotWith({ scopes = ALL, token, era = "legacy", ...world } = {}) {
  const user = await account(pool);
  await consent(pool, user, scopes);
  const bearer = await issue(pool, user, token ?? { scopes });
  const w = createWorld({ pool, servicePool, user, ...world });
  return { user, bearer, ...w, client: await ERAS[/** @type {"legacy"} */ (era)](w.app, ENDPOINT, bearer) };
}

/**
 * Every response of one client session against `app`, as the bytes and status the wire carried.
 * @param {any} app @param {"legacy" | "modern"} era @param {string} bearer @param {string} sessionId
 */
async function wire(app, era, bearer, sessionId) {
  /** @type {any[]} */
  const seen = [];
  const recording = {
    request: async (/** @type {string} */ url, /** @type {any} */ init) => {
      const res = await app.request(url, init);
      seen.push({ status: res.status, headers: [...res.headers], body: await res.clone().text() });
      return res;
    },
  };
  const client = await ERAS[era](recording, ENDPOINT, bearer);
  await attempt(client.listTools());
  await attempt(client.listResources());
  await attempt(client.readResource({ uri: SESSION_APP_URI }));
  await attempt(call(client, GET, { sessionId }));
  await attempt(call(client, GET, { sessionId: "cccccccc-0000-4000-8000-000000000000" }));
  await attempt(call(client, RESULTS, { sessionId }));
  for (const name of WRITE_TOOLS) await attempt(call(client, name, {}));
  await client.close();
  return seen;
}

/** @param {any} app @param {string} bearer @param {string} name @param {any} args */
async function rawCall(app, bearer, name, args) {
  const res = await appFetch(app)(ENDPOINT, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return { status: res.status, www: res.headers.get("www-authenticate"), body: await res.text() };
}

for (const era of ERA_NAMES) {
  describe(`practice writes, ${era} era`, () => {
    // Controls: hardcode `allowDiscovered: false` in mcp-practice.mjs (the client is a discovered one, so no write then
    // passes the token re-read); drop `replayed` from the shape of the submit (mcp-write-tools.mjs).
    it("start, submit, replay, skip and finish: one whole session through the card's tools", async () => {
      const p = await pilotWith({ era });
      const started = await call(p.client, START, startArgs());
      assert.ok(succeeded(started), text(started));
      assert.deepEqual(Object.keys(started.structuredContent).sort(), ["resumed", "snapshot"]);
      assert.equal(started.structuredContent.resumed, false);
      const args = submitArgs(started);
      const first = await call(p.client, SUBMIT, args);
      assert.ok(succeeded(first), text(first));
      assert.deepEqual(Object.keys(first.structuredContent).sort(), ["feedback", "replayed", "snapshot"]);
      assert.equal(first.structuredContent.replayed, false);
      assert.equal(first.structuredContent.feedback.selectedOptionId, "a");
      assert.equal(first.structuredContent.snapshot.counts.answered, 1);
      const again = await call(p.client, SUBMIT, args);
      assert.equal(again.structuredContent.replayed, true);
      const skip = submitArgs(first, { action: "skip" });
      delete skip.optionId;
      const skipped = await call(p.client, SUBMIT, skip);
      assert.ok(succeeded(skipped), text(skipped));
      const s = skipped.structuredContent.snapshot;
      const ended = await call(p.client, FINISH, {
        sessionId: s.sessionId,
        expectedSessionVersion: s.sessionVersion,
      });
      assert.deepEqual(Object.keys(ended.structuredContent), ["snapshot"]);
      assert.equal(ended.structuredContent.snapshot.status, "finished");
      const { rows } = await pool.query(`SELECT count(*)::int AS n FROM attempts WHERE user_id = $1`, [
        p.user,
      ]);
      assert.equal(rows[0].n, 1, "one attempt: the replay and the skip add none");
    });

    // Controls: drop the course id from the tool or argument description; accept a call with neither id.
    it("tells the model which of the two ids academy_get_session needs (#933)", async () => {
      const p = await pilotWith({ era });
      const tool = (await p.client.listTools()).tools.find((/** @type {any} */ t) => t.name === GET);
      assert.match(tool.description, /exactly one of sessionId or courseId/);
      assert.ok(tool.description.includes(`pass courseId "${COURSE}"`), tool.description);
      const { properties } = tool.inputSchema;
      assert.ok(properties.courseId.description.includes(`"${COURSE}"`), properties.courseId.description);
      assert.match(properties.sessionId.description, /this or courseId, never both/);
      assert.match(properties.mode.description, /Only with courseId/);
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal(tool.inputSchema.required, undefined, "the schema itself still requires neither");
      const neither = await call(p.client, GET, {});
      assert.equal(neither.structuredContent.error.code, "invalid_input");
    });

    // Controls: make a write tool model-visible; put the payload JSON in `content`; always emit `answerable`; ignore the
    // scopes for `answerable`; omit the course key.
    it("T13 (writes): visibility, annotations, templates, the answerable flag and the course key", async () => {
      const p = await pilotWith({ era });
      const listed = (await p.client.listTools()).tools;
      const tools = Object.fromEntries(listed.map((/** @type {any} */ t) => [t.name, t]));
      assert.deepEqual(Object.keys(tools).sort(), [...PILOT_TOOLS, ...WRITE_TOOLS].sort());
      const common = {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      };
      for (const [name, annotations] of /** @type {Array<[string, any]>} */ ([
        [START, common],
        [SUBMIT, common],
        [FINISH, { ...common, destructiveHint: true }],
      ])) {
        assert.deepEqual(tools[name].annotations, annotations, name);
        assert.deepEqual(tools[name]._meta.ui, { visibility: ["app"] }, name);
        assert.deepEqual(tools[name]._meta.securitySchemes, [{ type: "oauth2", scopes: ALL }], name);
        assert.equal(tools[name].inputSchema.additionalProperties, false, name);
        assert.ok(!Object.keys(tools[name].inputSchema.properties).some((k) => /user/i.test(k)), name);
      }
      assert.deepEqual(tools[GET]._meta.ui.visibility, ["model", "app"], "the only model-visible tool");
      assert.deepEqual(tools[RESULTS]._meta.ui, { visibility: ["app"] });

      const course = { id: COURSE, title: p.bank.getCourse(COURSE).title };
      const answering = (/** @type {any} */ r, /** @type {string} */ label, receipt = true) => {
        assert.deepEqual(r._meta[COURSE_KEY], course, label);
        assert.equal(r._meta[ANSWERABLE_KEY], true, label);
        assert.equal(typeof r._meta[RECEIPT_KEY], receipt ? "string" : "undefined", label);
        assert.equal(JSON.stringify([r.content, r.structuredContent]).includes("eceipt"), false, label);
      };
      // No session yet: a result with a null snapshot, answerable, so the card offers Start (no receipt: no item).
      const missing = await call(p.client, GET, { courseId: COURSE });
      assert.equal(missing.isError, undefined);
      assert.deepEqual(missing.structuredContent, { snapshot: null });
      assert.deepEqual(missing.content, [
        {
          type: "text",
          text: "No practice session is open. The learner can start one in the practice card.",
        },
      ]);
      answering(missing, "get, no session", false);
      const started = await call(p.client, START, startArgs());
      assert.deepEqual(started.content, [
        { type: "text", text: "Practice session ready. Answer in the practice card." },
      ]);
      answering(started, "start");
      const got = await call(p.client, GET, { courseId: COURSE });
      assert.deepEqual(got.content, [
        { type: "text", text: "Practice session state. Open it in the practice card." },
      ]);
      answering(got, "get");
      const submitted = await call(p.client, SUBMIT, submitArgs(got));
      assert.deepEqual(submitted.content, [
        { type: "text", text: "Practice response recorded. See the practice card." },
      ]);
      answering(submitted, "submit");
      const { sessionId, sessionVersion } = submitted.structuredContent.snapshot;
      const results = await call(p.client, RESULTS, { sessionId });
      assert.equal(results._meta?.[ANSWERABLE_KEY], undefined);
      const ended = await call(p.client, FINISH, { sessionId, expectedSessionVersion: sessionVersion });
      assert.deepEqual(ended.content, [{ type: "text", text: "Practice session ended." }]);
      for (const k of [COURSE_KEY, ANSWERABLE_KEY, RECEIPT_KEY]) assert.equal(ended._meta?.[k], undefined, k);

      // The write phase without practice.write in the effective scopes: the read tools work, and nothing offers an
      // answer. The effective scopes need both the token and the consent.
      for (const [label, o] of /** @type {Array<[string, any]>} */ ([
        ["neither", { scopes: READ_SCOPES }],
        ["the token alone", { scopes: READ_SCOPES, token: { scopes: ALL, forced: true } }],
        ["the consent alone", { scopes: ALL, token: { scopes: READ_SCOPES } }],
      ])) {
        const r = await pilotWith({ era, ...o });
        await r.service.start(r.user, startArgs());
        const g = await call(r.client, GET, { courseId: COURSE });
        assert.ok(succeeded(g), label);
        assert.deepEqual(g._meta[COURSE_KEY], course, label);
        assert.equal(ANSWERABLE_KEY in g._meta, false, label);
        assert.equal(RECEIPT_KEY in g._meta, false, label);
      }
    });

    // Control: rethrow the failure of a write tool (handler in mcp-tools.mjs): the SDK then sends its message.
    it("R11: an unmapped failure inside a write is one fixed line, with no code and nothing of the exception", async () => {
      const marker = "marked-database-internals";
      let failing = false;
      const p = await pilotWith({
        era,
        servicePool: {
          connect: async () => {
            const c = await servicePool.connect();
            if (!failing) return c;
            return pausedAt(c, "academy_oauth_lock_consent", async () => {
              throw new Error(marker);
            });
          },
        },
      });
      const started = await call(p.client, START, startArgs());
      const s = started.structuredContent.snapshot;
      const end = { sessionId: s.sessionId, expectedSessionVersion: s.sessionVersion };
      const earlier = await dumpAll(pool, p.user);
      failing = true;
      for (const [tool, args] of /** @type {Array<[string, any]>} */ ([
        [START, startArgs()],
        [SUBMIT, submitArgs(started)],
        [FINISH, end],
      ])) {
        const from = p.logs.length;
        const r = await attempt(call(p.client, tool, args));
        assert.equal(r.isError, true, `${tool}: ${JSON.stringify(r)}`);
        assert.deepEqual(r.content, [{ type: "text", text: "The request could not be completed." }], tool);
        assert.equal(r.structuredContent, undefined, `${tool}: no code, so the view offers a retry`);
        assert.equal(JSON.stringify([r, p.logs]).includes(marker), false, tool);
        const lines = p.logs.slice(from).map((l) => JSON.parse(l));
        assert.deepEqual(
          lines.map((l) => [l.tool, l.outcome, l.errorClass, l.errorCode]),
          [[tool, "error", "Error", undefined]],
        );
        assert.deepEqual(Object.keys(lines[0]), ["event", "tool", "outcome", "ms", "errorClass"], tool);
      }
      assert.deepEqual(await dumpAll(pool, p.user), earlier, "nothing is written");
    });

    // Control: rethrow the failure of a read tool (handler in mcp-tools.mjs).
    it("R11: an unmapped failure inside a read is the same fixed line", async () => {
      const marker = "marked-database-internals";
      let failing = false;
      const guarded =
        (/** @type {"connect" | "query"} */ method) =>
        async (/** @type {any[]} */ ...args) => {
          if (failing) throw new Error(marker);
          return /** @type {any} */ (servicePool)[method](...args);
        };
      const p = await pilotWith({
        era,
        servicePool: { connect: guarded("connect"), query: guarded("query") },
      });
      const started = await call(p.client, START, startArgs());
      const { sessionId } = started.structuredContent.snapshot;
      failing = true;
      for (const [tool, args] of /** @type {Array<[string, any]>} */ ([
        [GET, { sessionId }],
        [RESULTS, { sessionId }],
      ])) {
        const from = p.logs.length;
        const r = await attempt(call(p.client, tool, args));
        assert.equal(r.isError, true, `${tool}: ${JSON.stringify(r)}`);
        assert.deepEqual(r.content, [{ type: "text", text: "The request could not be completed." }], tool);
        assert.equal(r.structuredContent, undefined, tool);
        assert.equal(JSON.stringify([r, p.logs]).includes(marker), false, tool);
        const lines = p.logs.slice(from).map((l) => JSON.parse(l));
        assert.deepEqual(
          lines.map((l) => [l.tool, l.outcome, l.errorClass, l.errorCode]),
          [[tool, "error", "Error", undefined]],
        );
        assert.deepEqual(Object.keys(lines[0]), ["event", "tool", "outcome", "ms", "errorClass"], tool);
      }
    });

    // Controls: skip the receipt check (the gate of the submit in mcp-write-tools.mjs); for the two skip rows, exempt
    // skips in requireReceipt.
    it("T9: a missing, forged, foreign or expired receipt is stale_item with a fresh one; a replay needs none", async () => {
      const p = await pilotWith({ era });
      const started = await call(p.client, START, startArgs());
      const good = submitArgs(started);
      const s = started.structuredContent.snapshot;
      const bound = {
        userId: p.user,
        clientId: CHATGPT,
        sessionId: s.sessionId,
        sessionVersion: s.sessionVersion,
        position: s.currentItem.position,
        questionRevision: s.currentItem.questionRevision,
      };
      const minter = createViewReceipts({ secret: RECEIPT_SECRET, now: () => p.clock.date });
      assert.equal(minter.mint(bound), good.viewReceipt, "the receipt is bound to exactly these fields");
      const [expiry, mac] = good.viewReceipt.split(".");
      const changed = `${mac.slice(0, 5)}${mac[5] === "A" ? "B" : "A"}${mac.slice(6)}`;
      const later = (Number.parseInt(expiry, 36) + 60_000).toString(36);
      const otherKey = createViewReceipts({ secret: "another", now: () => p.clock.date });
      for (const [label, viewReceipt] of /** @type {Array<[string, any]>} */ ([
        ["missing", undefined],
        ["empty", ""],
        ["not a receipt", "x".repeat(60)],
        ["a changed MAC", `${expiry}.${changed}`],
        ["a later expiry on the same MAC", `${later}.${mac}`],
        ["another key", otherKey.mint(bound)],
        ["another user", minter.mint({ ...bound, userId: randomUUID() })],
        ["another client", minter.mint({ ...bound, clientId: "https://claude.ai/oauth/x-client-metadata" })],
        ["another session", minter.mint({ ...bound, sessionId: randomUUID() })],
        ["another version", minter.mint({ ...bound, sessionVersion: bound.sessionVersion + 1 })],
        ["another position", minter.mint({ ...bound, position: bound.position + 1 })],
        ["another question revision", minter.mint({ ...bound, questionRevision: "0".repeat(64) })],
      ])) {
        const args = { ...good, viewReceipt };
        if (viewReceipt === undefined) delete args.viewReceipt;
        const run = () => call(p.client, SUBMIT, args);
        const r = await refusesWithoutWriting(p.user, run, "stale_item", label);
        assert.equal(r.structuredContent.snapshot.sessionId, s.sessionId, label);
        assert.equal(r._meta[ANSWERABLE_KEY], true, label);
        assert.equal(r._meta[RECEIPT_KEY], good.viewReceipt, `${label}: a fresh receipt`);
        assert.equal(JSON.stringify(r).includes("Synthetic explanation"), false, label);
      }
      // A skip is a recorded write too, so it needs the receipt as an answer does.
      const skip = { ...good, action: "skip", idempotencyKey: randomUUID() };
      delete (/** @type {any} */ (skip).optionId);
      for (const [label, viewReceipt] of /** @type {Array<[string, string | undefined]>} */ ([
        ["a skip without a receipt", undefined],
        ["a skip with a forged receipt", `${expiry}.${changed}`],
      ])) {
        const args = { ...skip, viewReceipt };
        if (viewReceipt === undefined) delete args.viewReceipt;
        const r = await refusesWithoutWriting(
          p.user,
          () => call(p.client, SUBMIT, args),
          "stale_item",
          label,
        );
        assert.equal(r._meta[RECEIPT_KEY], good.viewReceipt, `${label}: a fresh receipt`);
      }
      // Expiry: refused from the instant it names, accepted up to it.
      p.clock.date = new Date(OPEN.getTime() + RECEIPT_TTL_MS);
      const submitGood = () => call(p.client, SUBMIT, good);
      const late = await refusesWithoutWriting(p.user, submitGood, "stale_item", "expired");
      assert.notEqual(late._meta[RECEIPT_KEY], good.viewReceipt);
      p.clock.date = new Date(OPEN.getTime() + RECEIPT_TTL_MS - 1);
      const ok = await submitGood();
      assert.ok(succeeded(ok), text(ok));
      // An exact replay returns the recorded result, with no receipt and long after its expiry.
      p.clock.date = new Date(OPEN.getTime() + 2 * RECEIPT_TTL_MS);
      const earlier = await dumpAll(pool, p.user);
      const bare = { ...good };
      delete (/** @type {any} */ (bare).viewReceipt);
      const replay = await call(p.client, SUBMIT, bare);
      assert.equal(replay.structuredContent.replayed, true, text(replay));
      assert.deepEqual(replay.structuredContent.feedback, ok.structuredContent.feedback);
      assert.deepEqual(await dumpAll(pool, p.user), earlier);
      // A genuine receipt of a state that has passed gets the service's own refusal, not stale_item.
      const passed = await refusesWithoutWriting(
        p.user,
        () =>
          call(p.client, SUBMIT, {
            ...good,
            idempotencyKey: randomUUID(),
            viewReceipt: minter.mint(bound),
          }),
        "version_conflict",
      );
      assert.equal(typeof passed._meta[RECEIPT_KEY], "string");
    });

    // Controls: drop the digest comparison (isPermittedEntry); keep `excerpt` in projectFeedbackForMcp; check the
    // receipt before the content gate (the submit of mcp-write-tools.mjs): a submit without a genuine receipt is then
    // stale_item, with a snapshot that carries the refused item; omit the course key on this refusal (the handler of
    // mcp-tools.mjs).
    it("T11 (writes): unlisted or changed items are never drawn, resumed or answered; no excerpt, no early key", async () => {
      // The web session of the course holds an item that is not listed: an MCP start would resume it.
      const p = await pilotWith({ era });
      const { snapshot } = await p.service.start(p.user, startArgs({ size: 6 }));
      const item = snapshot.currentItem;
      const id = { sessionId: snapshot.sessionId, expectedSessionVersion: snapshot.sessionVersion };
      const digest = /** @type {string} */ (p.allowlist.entries.get(item.questionId));
      const course = { id: COURSE, title: p.bank.getCourse(COURSE).title };
      const minter = createViewReceipts({ secret: RECEIPT_SECRET, now: () => p.clock.date });
      const genuine = () =>
        minter.mint({
          userId: p.user,
          clientId: CHATGPT,
          sessionId: snapshot.sessionId,
          sessionVersion: snapshot.sessionVersion,
          position: item.position,
          questionRevision: item.questionRevision,
        });
      const submit = (/** @type {{ viewReceipt?: string }} */ receipt = { viewReceipt: genuine() }) =>
        call(p.client, SUBMIT, {
          ...id,
          questionId: item.questionId,
          questionRevision: item.questionRevision,
          action: "answer",
          optionId: "a",
          idempotencyKey: randomUUID(),
          ...receipt,
        });
      for (const [label, spoil] of /** @type {Array<[string, () => unknown]>} */ ([
        ["unlisted", () => p.allowlist.entries.delete(item.questionId)],
        ["a stale digest", () => p.allowlist.entries.set(item.questionId, `sha256:${"0".repeat(64)}`)],
      ])) {
        spoil();
        for (const [tool, run] of /** @type {Array<[string, () => Promise<any>]>} */ ([
          ["resume", () => call(p.client, START, startArgs())],
          ["submit", () => submit()],
          ["submit without a receipt", () => submit({})],
          [
            "submit with a forged receipt",
            () => submit({ viewReceipt: `${genuine().split(".")[0]}.${"A".repeat(43)}` }),
          ],
          ["finish", () => call(p.client, FINISH, id)],
        ])) {
          const r = await refusesWithoutWriting(p.user, run, "content_not_permitted", `${label}, ${tool}`);
          assert.deepEqual(r.structuredContent, { error: { code: "content_not_permitted" } });
          assert.equal(r._meta?.[RECEIPT_KEY], undefined, `${label}, ${tool}: no receipt`);
          assert.deepEqual(
            r._meta?.[COURSE_KEY],
            tool === "finish" ? undefined : course,
            `${label}, ${tool}`,
          );
          assert.equal(JSON.stringify(r).includes("Synthetic"), false, `${label}, ${tool}: no bank text`);
        }
        p.allowlist.entries.set(item.questionId, digest);
      }
      assert.ok(succeeded(await submit()), "with the item listed again the same submit passes");

      // Starts draw only listed items whose text still has the listed digest.
      const all = p.bank.listQuestions(COURSE).map((/** @type {any} */ e) => e.id);
      const q = await pilotWith({ era, permit: all.slice(0, 3) });
      q.allowlist.entries.set(all[2], `sha256:${"0".repeat(64)}`);
      const started = await call(q.client, START, startArgs({ size: 6, filter: "all" }));
      assert.ok(succeeded(started), text(started));
      const drawn = await pool.query(`SELECT question_id FROM academy_session_item WHERE session_id = $1`, [
        started.structuredContent.snapshot.sessionId,
      ]);
      assert.deepEqual(drawn.rows.map((r) => r.question_id).sort(), all.slice(0, 2).sort());

      const shown = JSON.stringify(started);
      for (const leak of ["correctOptionId", "xplanation", "xcerpt", "example.test"])
        assert.equal(shown.includes(leak), false, `before the answer: ${leak}`);
      const open = started.structuredContent.snapshot.currentItem;
      assert.equal("correct" in open, false);
      for (const o of open.options) assert.deepEqual(Object.keys(o).sort(), ["id", "text"]);
      const answered = await call(q.client, SUBMIT, submitArgs(started));
      const f = answered.structuredContent.feedback;
      assert.equal(JSON.stringify(answered).includes("xcerpt"), false, "no excerpt in any field");
      assert.deepEqual(Object.keys(f.sources[0]).sort(), ["title", "url"]);
      assert.ok(["a", "b", "c", "d"].includes(f.correctOptionId));
      assert.deepEqual(Object.keys(f.options[0]).sort(), ["explanation", "id", "text"]);
      // Only that answer's key: the next question is still sealed.
      const next = JSON.stringify(answered.structuredContent.snapshot);
      for (const leak of ["correctOptionId", "xplanation"]) assert.equal(next.includes(leak), false, leak);
    });

    // #1003. Control: drop the `outdated` hook from the start of mcp-write-tools.mjs (the start is refused again), or
    // the outdated branch of the get in mcp-tools.mjs (the card is left with a refusal and no Start).
    it("a session whose question changed or left the bank: get offers Start, and Start replaces it", async () => {
      for (const [
        reason,
        change,
        expired,
      ] of /** @type {Array<[string, (b: any[], id: string) => any[], boolean]>} */ ([
        ["revision", (b, id) => b.map((q) => (q.id === id ? { ...q, stem: `${q.stem} Edited.` } : q)), false],
        ["missing", (b, id) => b.filter((q) => q.id !== id), true],
      ])) {
        const p = await pilotWith({ era });
        const started = await call(p.client, START, startArgs());
        const { snapshot } = started.structuredContent;
        const bank = syntheticBank(change(syntheticBundle(), snapshot.currentItem.questionId));
        const w = createWorld({ pool, servicePool, user: p.user, bank });
        const c = await ERAS[/** @type {"legacy"} */ (era)](w.app, ENDPOINT, p.bearer);
        const ref = { sessionId: snapshot.sessionId, expectedSessionVersion: snapshot.sessionVersion };
        if (expired) {
          await pool.query(
            `UPDATE academy_session SET created_at = created_at - interval '90 days',
               expires_at = expires_at - interval '90 days' WHERE id = $1`,
            [snapshot.sessionId],
          );
        }

        // By its id, and to finish it, it is still refused; the log names the cause and no response does.
        for (const [tool, args] of /** @type {Array<[string, any]>} */ ([
          [GET, { sessionId: snapshot.sessionId }],
          [FINISH, ref],
        ])) {
          const r = await refusesWithoutWriting(
            p.user,
            () => call(c, tool, args),
            "content_not_permitted",
            reason,
          );
          assert.deepEqual(r.structuredContent, { error: { code: "content_not_permitted" } });
          assert.ok(w.logs.at(-1)?.includes(`"reason":"${reason}"`), w.logs.at(-1));
        }

        const got = await call(c, GET, { courseId: COURSE });
        assert.deepEqual(got.structuredContent, { snapshot: null }, text(got));
        assert.equal(text(got), OUTDATED_SESSION_CONTENT);
        assert.equal(got._meta?.[ANSWERABLE_KEY], true);
        assert.ok(
          w.logs.at(-1)?.includes(`"outcome":"ok"`) && w.logs.at(-1)?.includes(`"reason":"${reason}"`),
        );

        const next = await call(c, START, startArgs());
        assert.ok(succeeded(next), text(next));
        assert.equal(next.structuredContent.resumed, false);
        assert.notEqual(next.structuredContent.snapshot.sessionId, snapshot.sessionId);
        const { rows } = await pool.query(
          `SELECT status, finished_reason FROM academy_session WHERE id = $1`,
          [snapshot.sessionId],
        );
        assert.deepEqual(rows, [{ status: "finished", finished_reason: expired ? "expired" : "replaced" }]);
      }
    });

    // A start that creates nothing must leave the outdated session as it was.
    it("an outdated session is kept when the start that would replace it creates nothing", async () => {
      const p = await pilotWith({ era });
      const started = await call(p.client, START, startArgs());
      const { snapshot } = started.structuredContent;
      const bank = syntheticBank(syntheticBundle().map((q) => ({ ...q, stem: `${q.stem} Edited.` })));
      const w = createWorld({ pool, servicePool, user: p.user, bank, permit: [] });
      w.allowlist.entries.set("q-zzzzzzzzzzzz", `sha256:${"0".repeat(64)}`);
      const c = await ERAS[/** @type {"legacy"} */ (era)](w.app, ENDPOINT, p.bearer);
      await refusesWithoutWriting(p.user, () => call(c, START, startArgs()), "no_eligible_questions");
      const { rows } = await pool.query(`SELECT status FROM academy_session WHERE id = $1`, [
        snapshot.sessionId,
      ]);
      assert.deepEqual(rows, [{ status: "active" }]);
    });

    // Control: skip the content gate when `replayed` is true, in createContentGate (both replays then pass) or in the
    // composed gate of the submit in mcp-write-tools.mjs (the submit's alone, with the key and every explanation).
    it("T11 (writes): an exact replay of a start or a submit is refused once an item is no longer permitted", async () => {
      const p = await pilotWith({ era });
      const startOnce = startArgs();
      const started = await call(p.client, START, startOnce);
      const submitOnce = submitArgs(started);
      const recorded = await call(p.client, SUBMIT, submitOnce);
      assert.ok(succeeded(recorded), text(recorded));
      const replays = /** @type {Array<[string, () => Promise<any>]>} */ ([
        ["the start", () => call(p.client, START, startOnce)],
        ["the submit", () => call(p.client, SUBMIT, submitOnce)],
      ]);
      /** While every item is permitted both calls are replays of what is recorded, and the submit's holds the key. */
      const replayed = async () => {
        const earlier = await dumpAll(pool, p.user);
        const again = await replays[0][1]();
        assert.equal(again.structuredContent.snapshot?.sessionId, submitOnce.sessionId, text(again));
        const r = await replays[1][1]();
        assert.equal(r.structuredContent.replayed, true, text(r));
        assert.deepEqual(r.structuredContent.feedback, recorded.structuredContent.feedback);
        assert.ok(JSON.stringify(r).includes("Synthetic explanation"));
        assert.deepEqual(await dumpAll(pool, p.user), earlier);
      };
      await replayed();
      const digest = /** @type {string} */ (p.allowlist.entries.get(submitOnce.questionId));
      for (const [label, spoil] of /** @type {Array<[string, () => unknown]>} */ ([
        ["unlisted", () => p.allowlist.entries.delete(submitOnce.questionId)],
        ["a stale digest", () => p.allowlist.entries.set(submitOnce.questionId, `sha256:${"0".repeat(64)}`)],
      ])) {
        spoil();
        for (const [what, run] of replays) {
          const at = `${label}, ${what}`;
          const r = await refusesWithoutWriting(p.user, run, "content_not_permitted", at);
          // The code alone: no snapshot and no feedback.
          assert.deepEqual(r.structuredContent, { error: { code: "content_not_permitted" } }, at);
          assert.deepEqual(
            r.content,
            [{ type: "text", text: '{"error":{"code":"content_not_permitted"}}' }],
            at,
          );
          assert.equal(r._meta?.[RECEIPT_KEY], undefined, `${at}: no receipt`);
          assert.equal(JSON.stringify(r).includes("Synthetic"), false, `${at}: no bank text`);
        }
        p.allowlist.entries.set(submitOnce.questionId, digest);
      }
      await replayed();
    });

    // Control: drop `clientId` from answerItem (service.mjs).
    it("T10: an answer over MCP stores `mcp` and the client id; one on the web stores no client", async () => {
      const p = await pilotWith({ era });
      const started = await call(p.client, START, startArgs());
      const r = await call(p.client, SUBMIT, submitArgs(started));
      const web = submitArgs(r);
      delete web.viewReceipt;
      await p.service.submit(p.user, web);
      const { rows } = await pool.query(
        `SELECT answered_via, client_id FROM academy_session_item
          WHERE session_id = $1 AND selected_option_id IS NOT NULL ORDER BY position`,
        [web.sessionId],
      );
      assert.deepEqual(rows, [
        { answered_via: "mcp", client_id: CHATGPT },
        { answered_via: "web", client_id: null },
      ]);
      // R29: the start counted against the caps of the mcp channel.
      const quota = await pool.query(
        `SELECT channel, sessions FROM academy_session_quota WHERE user_id = $1`,
        [p.user],
      );
      assert.deepEqual(quota.rows, [{ channel: "mcp", sessions: 1 }]);
    });

    // Control: pass channel `web` from the write tools (mcp-write-tools.mjs).
    it("T12 (writes): with the mock policy on, no write tool reaches a mock", async () => {
      const p = await pilotWith({ era, mock: true });
      const mockKey = randomUUID();
      const { snapshot: mock } = await p.service.start(p.user, startMock(mockKey, COURSE));
      assert.equal(mock.mode, "mock_exam");
      const id = { sessionId: mock.sessionId, expectedSessionVersion: mock.sessionVersion };
      const item = await pool.query(
        `SELECT question_id AS "questionId", question_revision AS "questionRevision"
           FROM academy_session_item WHERE session_id = $1 ORDER BY position LIMIT 1`,
        [mock.sessionId],
      );
      const named = { ...id, ...item.rows[0], idempotencyKey: randomUUID() };
      for (const [label, run] of /** @type {Array<[string, () => Promise<any>]>} */ ([
        ["submit", () => call(p.client, SUBMIT, { ...named, action: "answer", optionId: "a" })],
        ["finish", () => call(p.client, FINISH, id)],
      ])) {
        const r = await refusesWithoutWriting(p.user, run, "mode_not_available", label);
        assert.equal(r.structuredContent.snapshot, undefined, label);
      }
      // A start that reuses the mock's own start key is a conflict of that key: nothing of the mock is shown.
      const reused = await refusesWithoutWriting(
        p.user,
        () => call(p.client, START, startArgs({ idempotencyKey: mockKey })),
        "idempotency_conflict",
      );
      assert.equal(reused.structuredContent.snapshot, undefined);
      // `mode: mock_exam`, and the mock's own actions, are schema errors.
      for (const [tool, args] of /** @type {Array<[string, any]>} */ ([
        [START, startArgs({ mode: "mock_exam" })],
        [SUBMIT, { ...named, action: "flag" }],
      ])) {
        const earlier = await dumpAll(pool, p.user);
        const r = await attempt(call(p.client, tool, args));
        assert.ok(unserved(r), JSON.stringify(r));
        assert.deepEqual(await dumpAll(pool, p.user), earlier);
      }
      // A start on a course whose mock is active starts practice beside it; the mock is neither resumed nor touched.
      const started = await call(p.client, START, startArgs());
      assert.equal(started.structuredContent.snapshot.mode, "practice", text(started));
      assert.notEqual(started.structuredContent.snapshot.sessionId, mock.sessionId);
      const row = await pool.query(`SELECT status, version FROM academy_session WHERE id = $1`, [
        mock.sessionId,
      ]);
      assert.deepEqual(row.rows, [{ status: "active", version: mock.sessionVersion }]);
    });

    // Controls: compute the write phase at boot; cache the effective scopes per connection.
    it("T4 (writes): W, the window and the consent are read again on every call of one connection", async () => {
      // This verifier keeps answering for the token although a narrowing revokes it, so what is seen here is the
      // adapter's own reading of the consent and never the bearer check's.
      /** @type {any} */
      let kept;
      const p = await pilotWith({
        era,
        wrapVerifier: (/** @type {any} */ real) => ({
          verify: async (/** @type {string} */ t) => (kept ??= await real.verify(t)),
        }),
      });
      const started = await call(p.client, START, startArgs());
      const args = submitArgs(started);
      p.clock.date = new Date("2026-12-14T23:59:59.999Z");
      const early = await attempt(call(p.client, SUBMIT, args));
      assert.ok(unserved(early), `before W: ${JSON.stringify(early)}`);
      assert.deepEqual(namesOf(await p.client.listTools()), [...PILOT_TOOLS].sort());
      p.clock.date = new Date("2027-01-08T00:00:00.000Z");
      const late = await attempt(call(p.client, SUBMIT, args));
      assert.ok(unserved(late), `after the window: ${JSON.stringify(late)}`);
      assert.deepEqual(namesOf(await attempt(p.client.listTools())), []);
      p.clock.date = OPEN;
      const second = await call(p.client, SUBMIT, args);
      assert.ok(succeeded(second), text(second));
      await pool.query(`UPDATE "oauthConsent" SET scopes = $2 WHERE "userId" = $1`, [
        p.user,
        JSON.stringify(READ_SCOPES),
      ]);
      const earlier = await dumpAll(pool, p.user);
      const narrowed = await attempt(call(p.client, SUBMIT, submitArgs(second)));
      assert.match(narrowed.thrown ?? "", STEP_UP, JSON.stringify(narrowed));
      assert.deepEqual(await dumpAll(pool, p.user), earlier);
      const read = await call(p.client, GET, { courseId: COURSE });
      assert.ok(
        readsSession(read, second.structuredContent.snapshot.sessionId),
        "the read scopes are still consented",
      );
      assert.equal(ANSWERABLE_KEY in read._meta, false);
    });

    // Control: register the write tools whatever `writes` says (mcp-me.mjs).
    it("T3 (writes): for the pilot, WRITE off, W unset and the time before W are the same bytes; nobody else sees a write", async () => {
      const user = await account(pool);
      const other = await account(pool);
      for (const u of [user, other]) await consent(pool, u);
      const bearer = await issue(pool, user);
      const otherBearer = await issue(pool, other);
      const world = (/** @type {any} */ env = {}, at = OPEN) =>
        createWorld({ pool, servicePool, user, env, at });
      const off = world({
        ACADEMY_MCP_SESSION_WRITE: undefined,
        ACADEMY_MCP_PILOT_WRITE_FROM: undefined,
      });
      const { snapshot } = await off.service.start(user, startArgs());
      const seen = (/** @type {any} */ w, token = bearer) => wire(w.app, era, token, snapshot.sessionId);
      const expected = await seen(off);
      assert.ok(!JSON.stringify(expected).includes('answerable\\"'));
      assert.ok(
        expected.some((r) => r.body.includes(snapshot.currentItem.questionId)),
        "the reads are served",
      );
      for (const [label, w] of /** @type {Array<[string, any]>} */ ([
        ["WRITE off, W set", world({ ACADEMY_MCP_SESSION_WRITE: undefined })],
        ["WRITE `On`", world({ ACADEMY_MCP_SESSION_WRITE: "On" })],
        ["WRITE `true`", world({ ACADEMY_MCP_SESSION_WRITE: "true" })],
        ["W unset", world({ ACADEMY_MCP_PILOT_WRITE_FROM: undefined })],
        ["one ms before W", world({}, new Date("2026-12-14T23:59:59.999Z"))],
        ["no secret to key a receipt with", world({ BETTER_AUTH_SECRET: undefined })],
      ])) {
        assert.deepEqual(await seen(w), expected, label);
      }
      assert.notDeepEqual(await seen(world()), expected, "the write phase is not the same bytes");
      // Everybody else: the bytes of the build without any of it.
      const none = world({ ACADEMY_MCP_SESSION_READ: undefined, ACADEMY_MCP_SESSION_WRITE: undefined });
      assert.equal(none.practice, undefined);
      assert.deepEqual(await seen(world(), otherBearer), await seen(none, otherBearer), "another account");
    });

    // Control: `>` instead of `>=` for W (writeOpen in pilot-config.mjs).
    it("T1 (writes): the write tools exist from start(W) to the end of the window, to the millisecond", async () => {
      const p = await pilotWith({
        era,
        env: { ACADEMY_MCP_PILOT_START: "2027-01-04", ACADEMY_MCP_PILOT_WRITE_FROM: "2027-01-10" },
        at: new Date("2027-01-04T00:00:00.000Z"),
      });
      for (const [instant, tools] of /** @type {Array<[string, readonly string[]]>} */ ([
        ["2027-01-03T23:59:59.999Z", []],
        ["2027-01-04T00:00:00.000Z", PILOT_TOOLS],
        ["2027-01-09T23:59:59.999Z", PILOT_TOOLS],
        ["2027-01-10T00:00:00.000Z", [...PILOT_TOOLS, ...WRITE_TOOLS]],
        ["2027-02-02T23:59:59.999Z", [...PILOT_TOOLS, ...WRITE_TOOLS]],
        ["2027-02-03T00:00:00.000Z", []],
      ])) {
        p.clock.date = new Date(instant);
        assert.deepEqual(namesOf(await attempt(p.client.listTools())), [...tools].sort(), instant);
      }
    });

    // Controls: the learner id in the timing line; no line for a stepped-up or schema-refused write.
    it("T15 (writes): one timing line per write call, with no id, argument, question, answer, receipt or token", async () => {
      const p = await pilotWith({ era });
      const narrow = await issue(pool, p.user, { scopes: READ_SCOPES });
      const from = p.logs.length;
      const started = await call(p.client, START, startArgs());
      const args = submitArgs(started);
      const done = await call(p.client, SUBMIT, args);
      await call(p.client, SUBMIT, submitArgs(done, { viewReceipt: "x" }));
      const s = done.structuredContent.snapshot;
      await call(p.client, FINISH, { sessionId: s.sessionId, expectedSessionVersion: s.sessionVersion });
      await attempt(call(p.client, START, startArgs({ mode: "mock_exam" })));
      const narrowClient = await ERAS[era](p.app, ENDPOINT, narrow);
      await attempt(call(narrowClient, START, startArgs()));
      const lines = p.logs.slice(from).map((l) => JSON.parse(l));
      assert.deepEqual(
        lines.map((l) => [l.tool, l.outcome]),
        [
          [START, "ok"],
          [SUBMIT, "ok"],
          [SUBMIT, "stale_item"],
          [FINISH, "ok"],
          [START, "invalid_params"],
          [START, "insufficient_scope"],
        ],
      );
      for (const l of lines) assert.deepEqual(Object.keys(l), ["event", "tool", "outcome", "ms"]);
      for (const secret of [
        p.user,
        CHATGPT,
        p.bearer,
        narrow,
        s.sessionId,
        args.questionId,
        args.idempotencyKey,
        args.viewReceipt,
        RECEIPT_SECRET,
        COURSE,
        "Synthetic",
        "optionId",
      ]) {
        for (const l of p.logs) assert.equal(l.includes(secret), false, `a log line carries ${secret}`);
      }
    });
  });
}

describe("the step-up for practice.write", () => {
  // Control: require only the read scopes for a write tool (challengeFor in mcp-tools.mjs).
  it("a write without practice.write in the effective scopes is the 403 challenge; a read is not", async () => {
    const p = await pilotWith({ scopes: READ_SCOPES });
    for (const name of WRITE_TOOLS) {
      const r = await rawCall(p.app, p.bearer, name, startArgs());
      assert.equal(r.status, 403, name);
      assert.equal(
        r.www,
        `Bearer error="insufficient_scope", scope="${[...READ_SCOPES, WRITE].join(" ")}", resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp/me"`,
      );
    }
    assert.equal((await rawCall(p.app, p.bearer, GET, { courseId: COURSE })).status, 200);
    // Before W there is no write tool, so there is nothing to step up to.
    p.clock.date = new Date("2026-12-14T23:59:59.999Z");
    const early = await rawCall(p.app, p.bearer, START, startArgs());
    assert.equal(early.status, 200);
    assert.equal(early.www, null);
  });

  // Control: decide coverage over the union of the rows (scopesOf in mcp-tools.mjs).
  it("the three scopes split across two consent rows are no consent to write", async () => {
    const user = await account(pool);
    await consent(pool, user, READ_SCOPES);
    await consent(pool, user, [WRITE]);
    const bearer = await issue(pool, user, { forced: true });
    const w = createWorld({ pool, servicePool, user });
    assert.equal((await rawCall(w.app, bearer, START, startArgs())).status, 403);
  });
});

describe("what the handler of a write checks itself, after the router has let the request through", () => {
  /** A pilot with a started session, and `between`: run once after the router's decision, before the handler. */
  const decided = async () => {
    /** @type {{ afterChallenge?: () => Promise<unknown>, atRegister?: () => void }} */
    const between = {};
    const p = await pilotWith({
      wrapPractice: (/** @type {any} */ real) => ({
        ...real,
        challengeFor: async (/** @type {any[]} */ ...args) => {
          const stepUp = await real.challengeFor(...args);
          const run = between.afterChallenge;
          between.afterChallenge = undefined;
          await run?.();
          return stepUp;
        },
        // The router's last use of the practice tools, after it chose the write builder.
        register: (/** @type {any[]} */ ...args) => {
          real.register(...args);
          between.atRegister?.();
        },
      }),
    });
    const started = await call(p.client, START, startArgs());
    return { p, between, submit: () => call(p.client, SUBMIT, submitArgs(started)) };
  };

  // Control: judge a write by the read phase (`eligible` instead of `open` in guard, mcp-tools.mjs).
  it("the write phase: W is no longer reached when the handler runs, so not_available", async () => {
    const { p, between, submit } = await decided();
    between.atRegister = () => {
      p.clock.date = new Date("2026-12-14T23:59:59.999Z");
    };
    await refusesWithoutWriting(p.user, submit, "not_available");
  });

  // Control: judge a write by the read scopes (guard): the transaction then answers invalid_token instead.
  it("practice.write: a consent narrowed after the step-up decision is insufficient_scope", async () => {
    const { p, between, submit } = await decided();
    between.afterChallenge = () =>
      pool.query(`UPDATE "oauthConsent" SET scopes = $2 WHERE "userId" = $1`, [
        p.user,
        JSON.stringify(READ_SCOPES),
      ]);
    await refusesWithoutWriting(p.user, submit, "insufficient_scope");
  });

  // Control: do not count the write tools against the per-learner limit (guard).
  it("R29: writes count against the per-learner limit, and the one over it is busy and writes nothing", async () => {
    const p = await pilotWith();
    const started = await call(p.client, START, startArgs());
    const args = submitArgs(started);
    // One call is spent on the start; replays of one recorded submit use up the others.
    for (let n = 1; n < LEARNER_LIMIT.max; n += 1)
      assert.ok(succeeded(await call(p.client, SUBMIT, args)), `call ${n + 1}`);
    const earlier = await dumpAll(pool, p.user);
    const end = { sessionId: args.sessionId, expectedSessionVersion: args.expectedSessionVersion + 1 };
    for (const [tool, over] of /** @type {Array<[string, any]>} */ ([
      [START, startArgs()],
      [SUBMIT, args],
      [FINISH, end],
    ])) {
      const r = await call(p.client, tool, over);
      assert.equal(r.isError, true, tool);
      assert.match(text(r), /^429 /, tool);
      assert.equal(r.structuredContent, undefined, tool);
    }
    assert.deepEqual(await dumpAll(pool, p.user), earlier, "nothing is written");
    p.clock.date = new Date(OPEN.getTime() + LEARNER_LIMIT.windowMs);
    assert.ok(succeeded(await call(p.client, FINISH, end)), "the next window");
  });
});

describe("T2 (writes): the values that turn the write phase off, and what the boot says", () => {
  // Control: any value of the flag turns it on (mcp-practice.mjs).
  it("WRITE not exactly on, W missing, malformed or out of range, READ off, no secret", async () => {
    const user = await account(pool);
    await consent(pool, user);
    const bearer = await issue(pool, user);
    /** @type {Array<[string, any, readonly string[], RegExp | null]>} */
    const rows = [
      ["WRITE unset", { ACADEMY_MCP_SESSION_WRITE: undefined }, PILOT_TOOLS, null],
      ["W missing", { ACADEMY_MCP_PILOT_WRITE_FROM: undefined }, PILOT_TOOLS, /WRITE_FROM is missing/],
      [
        "READ off",
        { ACADEMY_MCP_SESSION_READ: undefined },
        [],
        /WRITE=on ignored: ACADEMY_MCP_SESSION_READ is not on/,
      ],
      [
        "no secret",
        { BETTER_AUTH_SECRET: undefined },
        PILOT_TOOLS,
        /WRITE=on ignored: no BETTER_AUTH_SECRET/,
      ],
    ];
    for (const v of ["", "ON", "1", "true", " on", "on "])
      rows.push([`WRITE ${JSON.stringify(v)}`, { ACADEMY_MCP_SESSION_WRITE: v }, PILOT_TOOLS, null]);
    // An invalid W turns the whole pilot off, not only its writes.
    for (const v of ["", "2026-12-32", "2026-12-08", "2027-01-08", "15-12-2026", " 2026-12-15"])
      rows.push([`W ${JSON.stringify(v)}`, { ACADEMY_MCP_PILOT_WRITE_FROM: v }, [], /WRITE_FROM is invalid/]);
    for (const [label, env, tools, line] of rows) {
      const w = createWorld({ pool, servicePool, user, env });
      const c = await ERAS.legacy(w.app, ENDPOINT, bearer);
      assert.deepEqual(namesOf(await attempt(c.listTools())), [...tools].sort(), label);
      const said = w.logs.filter((l) => l.startsWith("[boot] ACADEMY_MCP_SESSION_WRITE"));
      if (line === null) assert.deepEqual(said, [], label);
      else assert.ok(said.length === 1 && line.test(said[0]), `${label}: ${w.logs.join("\n")}`);
      for (const l of w.logs) assert.ok(!l.includes(user) && !l.includes(CHATGPT), label);
    }
  });
});

describe("T8: the consent lock and the token re-read inside the write transaction", () => {
  const narrow = `UPDATE "oauthConsent" SET scopes = '${JSON.stringify(READ_SCOPES)}' WHERE "userId" = $1`;
  const remove = `DELETE FROM "oauthConsent" WHERE "userId" = $1`;
  /** The statements of the learner's and the operator's revocation, without their commit. */
  const revokeAs = async (/** @type {any} */ c, /** @type {string} */ user) => {
    await c.query("SELECT academy_oauth_lock_pair($1, $2)", [user, CHATGPT]);
    await c.query(remove, [user]);
    await c.query("SELECT academy_oauth_revoke_pair($1, $2)", [user, CHATGPT]);
  };
  /** The three writes of one learner with an active session. @returns {Array<[string, () => Promise<any>]>} */
  const writesOf = (/** @type {any} */ p, /** @type {any} */ started) => {
    const s = started.structuredContent.snapshot;
    const end = { sessionId: s.sessionId, expectedSessionVersion: s.sessionVersion };
    return [
      ["start", () => call(p.client, START, startArgs())],
      ["submit", () => call(p.client, SUBMIT, submitArgs(started))],
      ["finish", () => call(p.client, FINISH, end)],
    ];
  };

  // Control: no authorizeWrite hook at all.
  it("a revocation, narrowing or deletion committed after the bearer check and before the write records nothing", async () => {
    for (const [label, change] of /** @type {Array<[string, (u: string) => Promise<unknown>]>} */ ([
      ["revoked", (u) => revokePair(pool, u, CHATGPT)],
      ["narrowed to read only", (u) => pool.query(narrow, [u])],
      ["deleted", (u) => pool.query(remove, [u])],
    ])) {
      for (const n of [0, 1, 2]) {
        const between = interposedPool(servicePool);
        const p = await pilotWith({ servicePool: between });
        const started = await call(p.client, START, startArgs());
        const [tool, run] = writesOf(p, started)[n];
        between.before = () => change(p.user);
        const r = await refusesWithoutWriting(p.user, run, "invalid_token", `${label}, ${tool}`);
        assert.deepEqual(r.structuredContent, { error: { code: "invalid_token" } });
        assert.equal(r._meta?.[RECEIPT_KEY], undefined);
      }
    }
  });

  // Controls: no consent lock (the token re-read alone): the write is then not seen waiting, and records the answer.
  // Read the token before the consent lock: the narrowing that keeps the required scopes then records the answer, since
  // the lock still succeeds and only a read after it sees that the pair's tokens are gone.
  it("a write waits for a revocation, narrowing or deletion in flight, then records nothing; no deadlock", async () => {
    const { waitForLockWait } = lockTools(pool);
    for (const [label, change] of /** @type {Array<[string, (c: any, u: string) => Promise<unknown>]>} */ ([
      ["revoked", revokeAs],
      ["narrowed to read only", (c, u) => c.query(narrow, [u])],
      [
        "narrowed to the required scopes",
        (c, u) =>
          c.query(`UPDATE "oauthConsent" SET scopes = $2 WHERE "userId" = $1`, [
            u,
            JSON.stringify(WRITE_REQUIRED_SCOPES),
          ]),
      ],
      ["deleted", (c, u) => c.query(remove, [u])],
    ])) {
      const p = await pilotWith();
      const started = await call(p.client, START, startArgs());
      const other = await pool.connect();
      try {
        await other.query("BEGIN");
        await change(other, p.user);
        const run = async () => {
          const pending = settle(call(p.client, SUBMIT, submitArgs(started)));
          assert.match(await waitForLockWait(SERVICE_APP), /academy_oauth_lock_consent/, label);
          await other.query("COMMIT");
          const { value, error } = await pending;
          assert.equal(error, undefined, label);
          return value;
        };
        await refusesWithoutWriting(p.user, run, "invalid_token", label);
      } finally {
        await other.query("ROLLBACK").catch(() => {});
        other.release();
      }
    }
  });

  // Control: answer every failure of the lock as invalid_token (createWriteAuthorizer).
  it("a write that cannot get the consent lock in time is temporarily_unavailable, never invalid_token", async () => {
    const p = await pilotWith();
    const started = await call(p.client, START, startArgs());
    const submit = () => call(p.client, SUBMIT, submitArgs(started));
    const held = await lockTools(pool).hold(remove, [p.user]);
    try {
      await refusesWithoutWriting(p.user, submit, "temporarily_unavailable");
    } finally {
      await held.release();
    }
    const ok = await submit();
    assert.ok(succeeded(ok), "the deletion was rolled back, so the write is authorized");
  });

  // Control: run authorizeWrite after the session lock (service.mjs): the write then waits for the session row and
  // answers temporarily_unavailable.
  it("the authorization comes before the first session row lock", async () => {
    for (const n of [0, 1, 2]) {
      const between = interposedPool(servicePool);
      const p = await pilotWith({ servicePool: between });
      const started = await call(p.client, START, startArgs());
      const [tool, run] = writesOf(p, started)[n];
      const held = await lockTools(pool).hold(`SELECT 1 FROM academy_session WHERE user_id = $1 FOR UPDATE`, [
        p.user,
      ]);
      try {
        between.before = () => pool.query(remove, [p.user]);
        assert.equal(codeOf(await run()), "invalid_token", tool);
      } finally {
        await held.release();
      }
    }
  });

  // Control: lock with the token's scopes instead of the fixed set.
  it("the lock asks for the fixed scope set, so a token scope the consent lacks does not refuse a covered write", async () => {
    /** @type {any[]} */
    const asked = [];
    const recording = {
      connect: async () => {
        const c = await servicePool.connect();
        return {
          query: (/** @type {any} */ t, /** @type {any} */ v) => {
            if (String(t?.text ?? t).includes("academy_oauth_lock_consent")) asked.push(v);
            return c.query(t, v);
          },
          release: (/** @type {any} */ e) => c.release(e),
        };
      },
    };
    const p = await pilotWith({
      servicePool: recording,
      scopes: [...WRITE_REQUIRED_SCOPES],
      token: { scopes: ALL, forced: true },
    });
    const r = await call(p.client, START, startArgs());
    assert.ok(succeeded(r), text(r));
    const fixed = ["academy:progress.read", "academy:practice.read", "academy:practice.write"];
    assert.deepEqual(asked, [[p.user, CHATGPT, JSON.stringify(fixed)]]);
  });

  // Controls: `allowDiscovered: true` in mcp-practice.mjs: the writes are then recorded. `allowDiscovered: false`
  // there: the first world's writes are then refused.
  it("a discovered client writes while CIMD is on; with CIMD off the re-read refuses a token the bearer check let in", async () => {
    const on = await pilotWith();
    const { rows } = await pool.query(`SELECT "clientDiscoveryId" AS d FROM "oauthClient"`);
    assert.deepEqual(rows, [{ d: "cimd" }], "the pilot's client is a discovered one");
    for (const n of [0, 1, 2]) {
      const started = await call(on.client, START, startArgs());
      const [tool, run] = writesOf(on, started)[n];
      const r = await run();
      assert.ok(succeeded(r), `${tool}: ${text(r)}`);
    }
    const off = await pilotWith({ cimd: false });
    const { snapshot } = await off.service.start(off.user, startArgs());
    const got = await call(off.client, GET, { courseId: COURSE });
    assert.equal(got.structuredContent.snapshot.sessionId, snapshot.sessionId, "the bearer check accepts it");
    for (const [tool, run] of writesOf(off, got)) {
      const r = await refusesWithoutWriting(off.user, run, "invalid_token", `CIMD off, ${tool}`);
      assert.deepEqual(r.structuredContent, { error: { code: "invalid_token" } });
    }
  });

  // Controls: skip the token re-read (createWriteAuthorizer); for the narrowed row, drop the scope comparison of
  // tokenRowIsLive (bearer.mjs).
  it("a token row that ended after the bearer check, the consent intact, is invalid_token", async () => {
    for (const [label, sql] of [
      ["revoked", `UPDATE "oauthAccessToken" SET revoked = now() WHERE "userId" = $1`],
      [
        "expired",
        `UPDATE "oauthAccessToken" SET "expiresAt" = now() - interval '1 second' WHERE "userId" = $1`,
      ],
      ["deleted", `DELETE FROM "oauthAccessToken" WHERE "userId" = $1`],
      [
        "without practice.write",
        `UPDATE "oauthAccessToken" SET scopes = '${JSON.stringify(READ_SCOPES)}' WHERE "userId" = $1`,
      ],
    ]) {
      const between = interposedPool(servicePool);
      const p = await pilotWith({ servicePool: between });
      const started = await call(p.client, START, startArgs());
      between.before = () => pool.query(sql, [p.user]);
      const submit = () => call(p.client, SUBMIT, submitArgs(started));
      await refusesWithoutWriting(p.user, submit, "invalid_token", label);
      const { rows } = await pool.query(`SELECT scopes FROM "oauthConsent" WHERE "userId" = $1`, [p.user]);
      assert.deepEqual(rows, [{ scopes: ALL }], `${label}: the consent is intact`);
    }
  });

  // Control: now() instead of clock_timestamp() in RECHECK_SQL (bearer.mjs): it stands still at the BEGIN of the write.
  it("a token or a sign-in session that expires while the write waits for its locks is invalid_token", async () => {
    for (const [label, expire] of [
      ["the token", `UPDATE "oauthAccessToken" SET "expiresAt" = clock_timestamp() WHERE "userId" = $1`],
      ["its session", `UPDATE "session" SET "expiresAt" = clock_timestamp() WHERE "userId" = $1`],
    ]) {
      /** @type {(() => Promise<unknown>) | null} */
      let atLock = null;
      const p = await pilotWith({
        servicePool: {
          connect: async () => {
            const c = await servicePool.connect();
            const run = atLock;
            atLock = null;
            return run ? pausedAt(c, "academy_oauth_lock_consent", run) : c;
          },
        },
      });
      const sid = randomUUID();
      await pool.query(
        `INSERT INTO "session" (id, "expiresAt", token, "createdAt", "updatedAt", "userId")
         VALUES ($1, now() + interval '1 hour', $1, now(), now(), $2)`,
        [sid, p.user],
      );
      await pool.query(`UPDATE "oauthAccessToken" SET "sessionId" = $2 WHERE "userId" = $1`, [p.user, sid]);
      const started = await call(p.client, START, startArgs());
      assert.ok(succeeded(started), text(started));
      atLock = () => pool.query(expire, [p.user]);
      const submit = () => call(p.client, SUBMIT, submitArgs(started));
      await refusesWithoutWriting(p.user, submit, "invalid_token", label);
      assert.equal(atLock, null, label);
    }
  });

  // Control: drop any one of the comparisons of tokenRowIsLive (bearer.mjs).
  it("tokenRowIsLive: the row must be of this user and this client and hold every scope asked for", async () => {
    const user = await account(pool);
    await consent(pool, user);
    const bearer = await issue(pool, user, { scopes: READ_SCOPES });
    const { rows } = await pool.query(`SELECT id FROM "oauthAccessToken" WHERE token = $1`, [
      hashBearer(bearer),
    ]);
    const who = {
      rowId: rows[0].id,
      userId: user,
      clientId: CHATGPT,
      scopes: READ_SCOPES,
      resource: ENDPOINT,
      allowDiscovered: true,
    };
    const live = (/** @type {any} */ over = {}) =>
      tokenRowIsLive(/** @type {any} */ (pool), { ...who, ...over });
    assert.equal(await live(), true);
    for (const [label, over] of /** @type {Array<[string, any]>} */ ([
      ["another row id", { rowId: randomUUID() }],
      ["another user", { userId: randomUUID() }],
      ["another client", { clientId: "https://claude.ai/oauth/x-client-metadata" }],
      ["a scope the token lacks", { scopes: WRITE_REQUIRED_SCOPES }],
      ["another resource", { resource: `${BASE}/mcp` }],
      ["discovered clients not allowed", { allowDiscovered: undefined }],
    ])) {
      assert.equal(await live(over), false, label);
    }
  });

  // Controls: drop `allowDynamic` from the values of tokenRowIsLive (bearer.mjs) or from its call in
  // createWriteAuthorizer (mcp-write-tools.mjs).
  it("a dynamically registered client (the dcr_ class) is authorized only with allowDynamic", async () => {
    const user = await account(pool);
    const clientId = `dcr_${"w".repeat(32)}`;
    await consent(pool, user, ALL, clientId);
    const bearer = await issue(pool, user, { clientId });
    const { rows } = await pool.query(`SELECT id FROM "oauthAccessToken" WHERE token = $1`, [
      hashBearer(bearer),
    ]);
    const authorize = (/** @type {boolean | undefined} */ allowDynamic) =>
      createWriteAuthorizer({ resource: ENDPOINT, allowDiscovered: true, allowDynamic })({
        userId: user,
        clientId,
        tokenRowId: rows[0].id,
      })(pool);
    await authorize(true);
    await assert.rejects(authorize(undefined), WriteNotAuthorized);
    await assert.rejects(authorize(false), WriteNotAuthorized);
  });

  // The pilot's client is never a dynamic one, so only the value that reaches the re-read can show the wiring.
  // Control: pass a constant as `allowDynamic` in createPracticeFromEnv (mcp-practice.mjs).
  it("the write tools take allowDynamic from the DCR flag", async () => {
    for (const dcr of [true, false]) {
      /** @type {any[]} */
      const rechecks = [];
      const recording = {
        connect: async () => {
          const client = await servicePool.connect();
          return {
            query: (/** @type {any} */ t, /** @type {any} */ v) => {
              if (/"oauthAccessToken"/.test(String(t?.text ?? t))) rechecks.push(v);
              return client.query(t, v);
            },
            release: (/** @type {any} */ e) => client.release(e),
          };
        },
      };
      const p = await pilotWith({ dcr, servicePool: recording });
      const started = await call(p.client, START, startArgs());
      assert.ok(succeeded(started), text(started));
      assert.deepEqual(
        rechecks.map((v) => v.slice(3)),
        [[true, dcr]],
      );
    }
  });

  // Control: skip lockUserRow in the write transactions (service.mjs): the write then answers invalid_token.
  it("an account deletion in flight: the write waits for it, then not_found; nothing is left, no deadlock", async () => {
    const { waitForLockWait } = lockTools(pool);
    for (const n of [0, 1, 2]) {
      const p = await pilotWith();
      const started = await call(p.client, START, startArgs());
      const [tool, run] = writesOf(p, started)[n];
      const deleting = await lockTools(pool).hold(`DELETE FROM "user" WHERE id = $1`, [p.user]);
      let how = /** @type {"COMMIT" | "ROLLBACK"} */ ("ROLLBACK");
      let pending;
      try {
        pending = settle(run());
        assert.match(await waitForLockWait(SERVICE_APP), /"user"/, tool);
        how = "COMMIT";
      } finally {
        await deleting.release(how);
      }
      const { value, error } = await pending;
      assert.equal(error, undefined, tool);
      assert.deepEqual(value.structuredContent, { error: { code: "not_found" } }, tool);
      for (const [table, rows] of Object.entries(await dumpAll(pool, p.user)))
        assert.deepEqual(rows, [], `${tool}: ${table}`);
    }
  });

  // Control: skip tryLearnerLock in submit (service.mjs): the submit then waits for the session row and times out.
  it("a clear-history in flight makes the write session_busy; afterwards there is nothing to write to", async () => {
    const p = await pilotWith();
    const started = await call(p.client, START, startArgs());
    const submit = () => call(p.client, SUBMIT, submitArgs(started));
    const c = await pool.connect();
    /** @type {(v?: unknown) => void} */
    let reached = () => {};
    /** @type {(v?: unknown) => void} */
    let go = () => {};
    const atCommit = new Promise((r) => (reached = r));
    const released = new Promise((r) => (go = r));
    try {
      // The real transaction, stopped right before its commit.
      const stopping = {
        query: async (/** @type {string} */ t, /** @type {any} */ v) => {
          if (t === "COMMIT") {
            reached();
            await released;
          }
          return c.query(t, v);
        },
      };
      const clearing = clearLearnerHistory(stopping, p.user);
      await atCommit;
      assert.equal(codeOf(await submit()), "session_busy");
      go();
      await clearing;
    } finally {
      go();
      c.release();
    }
    assert.equal(codeOf(await submit()), "not_found");
    const left = await dumpAll(pool, p.user);
    assert.deepEqual([left.session, left.item, left.attempts], [[], [], []]);
  });
});

// The projection names its fields: one the service may add later does not reach a host by itself.
// The answer's timestamp is not on PRIVACY.md's list of what an app receives, so it is not passed either.
// Two excerpts of one page are one source once the excerpt is cut; another link is another source.
// Controls: spread `f` into the result; pass `attemptedAt` through; map every source without distinctSources.
test("projectFeedbackForMcp passes the named fields only", () => {
  const out = projectFeedbackForMcp({
    position: 0,
    questionId: "q",
    correct: true,
    secret: 1,
    attemptedAt: "2026-12-11T22:00:00.000Z",
    options: [{ id: "a", text: "t", explanation: "e", correct: true }],
    sources: [
      { title: "T", url: "u", excerpt: "x" },
      { title: "T", url: "u", excerpt: "y" },
      { title: "T", url: "v", excerpt: "z" },
    ],
  });
  assert.deepEqual(out, {
    position: 0,
    questionId: "q",
    correct: true,
    options: [{ id: "a", text: "t", explanation: "e" }],
    sources: [
      { title: "T", url: "u" },
      { title: "T", url: "v" },
    ],
  });
});

// design.md fixes the lifetime, the key derivation and the format. The literal was computed apart from this code:
// HKDF-SHA-256 (RFC 5869) and HMAC-SHA-256 by Python's hmac, over the sorted-key JSON of the fields below.
// Controls: another lifetime; another HKDF info, or a salt; another field order or name in the MAC.
test("a receipt lives 15 minutes and has exactly the documented form", () => {
  assert.equal(RECEIPT_TTL_MS, 900_000);
  const receipts = createViewReceipts({ secret: "literal-secret", now: () => OPEN });
  const receipt = receipts.mint({
    userId: "user-1",
    clientId: CHATGPT,
    sessionId: "11111111-1111-4111-8111-111111111111",
    sessionVersion: 3,
    position: 2,
    questionRevision: "ab".repeat(32),
  });
  assert.equal(receipt, "mxvowdk0._YipYj5fOLvspvCwJ6CxNghxCqQPIjsakd0uvFmrNgM");
  assert.ok(receipt.length <= 256, "the input schema takes it");
});

// Control: drop the check of the secret (createViewReceipts): an empty one then keys the receipts.
test("a receipt needs a secret", () => {
  for (const secret of [undefined, ""])
    assert.throws(() => createViewReceipts({ secret: /** @type {any} */ (secret) }), TypeError);
});
