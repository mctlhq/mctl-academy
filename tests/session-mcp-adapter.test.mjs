/**
 * The practice session tools of /mcp/me, read phase (issue #746, PR3), over the real personal router, the real session
 * service and the real tables, in both protocol eras. Synthetic questions only: no Academy question text is used.
 *
 * Covered, with the control each test names in its title or comment:
 *   - who gets the tools, and T3: every request that is not the pilot pair in the read phase is served byte for byte as
 *     the build with every pilot value unset (another account, another client, the pair outside the window, the
 *     question list missing or invalid), in both eras;
 *   - T4: consent narrowed, revoked, the token expired or the window ending between two calls of one connection;
 *   - the step-up: HTTP 403 `insufficient_scope` with the union of baseline, consented and required scopes, for tool
 *     calls and for resources/read of the view; a consent that cannot be read is a 503, never a pass;
 *   - the content gate, the trimmed results, the channel, the limit, and that no write tool exists;
 *   - T12 (reads): with the mock policy on, a mock session reached by id or by resume answers `mode_not_available`;
 *   - T13 (reads): annotations, visibility, `content` templates and the course key, also on `not_found`;
 *   - T15: the pilot's log lines carry no learner id, client id, argument, question, answer, receipt or token.
 * The list loader's states (R26 rows of T2) are tests/mcp-pilot-allowlist.test.mjs; the view document is
 * tests/session-app-view-1-served.test.mjs.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { Hono } from "hono";
import * as z from "zod";
import { challenge, createPersonalMcpRouter } from "../server/academy/mcp-me.mjs";
import { readsSession, refused, succeeded } from "./helpers/session-result.mjs";
import { createPracticeFromEnv } from "../server/academy/session/mcp-practice.mjs";
import {
  CONTENT_TEMPLATES,
  NO_OPEN_SESSION_CONTENT,
  COURSE_KEY,
  LEARNER_LIMIT,
  PILOT_TOOLS,
  createPracticeMcp,
  errorFields,
} from "../server/academy/session/mcp-tools.mjs";
import { READ_ONLY } from "../server/academy/mcp-result.mjs";
import { disclosureDigest } from "../shared/mcp-pilot-allowlist.mjs";
import { openPracticeList } from "../server/academy/session/content-gate.mjs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  SESSION_APP_HTML,
  SESSION_APP_URI,
  registerSessionWidget,
} from "../server/academy/session/session-widget.mjs";
import { readPilotConfig } from "../server/academy/pilot-config.mjs";
import { createSessionService } from "../server/academy/session/service.mjs";
import { createBearerVerifier, hashBearer } from "../server/academy/bearer.mjs";
import { createThrowawayDb, insertGrant, migrateMain } from "./helpers/oauth-db.mjs";
import { FENCE_SQL } from "./helpers/oauth-fence-stamp.mjs";
import { courseM, mockBankOf, mockCourse, mockService, startMock } from "./helpers/mock-fixture.mjs";
import { cleanBanks } from "./helpers/session-fixture.mjs";
import { ERAS, appFetch } from "./session-app/eras.mjs";
import { cleanSyntheticBanks, seeded, syntheticBank } from "./session-app/synthetic-bank.mjs";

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
  cleanBanks();
});
const it = (/** @type {string} */ name, /** @type {() => Promise<void> | void} */ fn) =>
  test(name, { skip: SKIP }, fn);

const BASE = "http://localhost:8080";
const URL_ = `${BASE}/mcp/me`;
const CHATGPT = "https://chatgpt.com/oauth/client.json";
const READ = "academy:practice.read";
const BASELINE = ["academy:progress.read", "offline_access"];
const INSIDE = new Date("2026-12-20T10:00:00Z");
/** The pilot values of every eligible setup: the window is 2026-12-09T00:00:00.000Z to 2027-01-08T00:00:00.000Z. */
const PILOT_ENV = (/** @type {string} */ user) => ({
  ACADEMY_MCP_SESSION_READ: "on",
  ACADEMY_MCP_PILOT_START: "2026-12-09",
  ACADEMY_MCP_PILOT_USER: user,
  ACADEMY_MCP_PILOT_CLIENT: CHATGPT,
});
let seq = 0;

async function account(login = "someone") {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO "user" (id, name, email, "emailVerified", "githubLogin", "createdAt", "updatedAt")
     VALUES ($1, 'n', $1 || '@x.test', true, $2, now(), now())`,
    [id, login],
  );
  return id;
}
async function consent(userId, scopes, clientId = CHATGPT) {
  await pool.query(
    `INSERT INTO "oauthClient" (id, "clientId", "redirectUris", "tokenEndpointAuthMethod", "skipConsent", "requirePKCE",
       scopes, "grantTypes", "responseTypes", "createdAt", "updatedAt")
     VALUES ($1, $1, '["http://127.0.0.1:9/cb"]', 'none', false, true, '[]', '[]', '[]', now(), now())
     ON CONFLICT DO NOTHING`,
    [clientId],
  );
  await pool.query(
    `INSERT INTO "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt", "academyFence")
     VALUES ($1, $2, $3, $4, now(), now(), ${FENCE_SQL})`,
    [`c-${seq++}`, clientId, userId, JSON.stringify(scopes)],
  );
}

/** A baseline surface registered on every build, so "the same as the baseline" compares non-empty lists. */
function registerBaseline(/** @type {any} */ server) {
  server.registerTool(
    "probe",
    { title: "Probe", description: "A baseline tool.", inputSchema: z.object({}).strict() },
    async () => ({ content: [{ type: "text", text: "probe" }] }),
  );
  server.registerResource(
    "probe-view",
    "ui://probe/1.0.0",
    { title: "Probe", mimeType: "text/plain" },
    async () => ({ contents: [{ uri: "ui://probe/1.0.0", mimeType: "text/plain", text: "probe" }] }),
  );
}

/**
 * @param {object} o
 * @param {string} [o.user] the pilot's user id (ACADEMY_MCP_PILOT_USER); unset with `unset`
 * @param {Set<string> | "all" | "none"} [o.permit] the question ids on the list ("all": every one of the course)
 * @param {"missing" | "invalid" | "loaded"} [o.listState]
 * @param {Date | (() => Date)} [o.now] a fixed instant, or a clock read on every call
 * @param {Record<string, string>} [o.env] overrides of the pilot values
 * @param {boolean} [o.unset] every pilot value unset (the baseline build), READ still on
 * @param {boolean} [o.open] practice open to everyone: ACADEMY_MCP_PRACTICE_OPEN on, no pilot value, the open list
 * @param {{ service: any, bank: any, course: string }} [o.runtime] another service and bank (the mock block)
 * @param {any} [o.authPool] another pool for the consent read
 * @param {any} [o.verifier] another bearer verifier (the real one, on this database)
 */
function setup({
  user = "unset",
  permit = "all",
  listState = "loaded",
  now = INSIDE,
  env = {},
  unset = false,
  open = false,
  runtime,
  authPool,
  verifier: realVerifier,
}) {
  const bank = runtime?.bank ?? syntheticBank();
  const service = runtime?.service ?? createSessionService({ pool, bank, random: seeded(5) });
  const course = runtime?.course ?? "course-one";
  /** @type {Map<string, string>} */
  const entries = new Map();
  if (permit !== "none" && listState === "loaded") {
    for (const entry of bank.listQuestions(course)) {
      if (permit === "all" || permit.has(entry.id)) entries.set(entry.id, disclosureDigest(entry.question));
    }
  }
  const allowlist = open ? /** @type {any} */ (openPracticeList()) : { state: listState, course, entries };
  const config = { publicBaseUrl: BASE, resource: URL_, practice: true };
  /** @type {string[]} */
  const logs = [];
  const practice = createPracticeFromEnv({
    env: unset
      ? { ACADEMY_MCP_SESSION_READ: "on" }
      : open
        ? { ACADEMY_MCP_SESSION_READ: "on", ACADEMY_MCP_PRACTICE_OPEN: "on", ...env }
        : { ...PILOT_ENV(user), ...env },
    authPool: authPool ?? pool,
    mcpAuthConfig: config,
    sessionsOn: true,
    runtime: () => ({ service, bank }),
    allowlist: /** @type {any} */ (allowlist),
    now: typeof now === "function" ? now : () => now,
    warn: (l) => logs.push(l),
    log: (l) => logs.push(l),
  });
  /** @type {Map<string, any>} */
  const tokens = new Map();
  const verifier = realVerifier ?? {
    verify: async (/** @type {string} */ token) =>
      tokens.has(token)
        ? { ok: true, rowId: token, authInfo: tokens.get(token) }
        : { ok: false, status: 401, error: "invalid_token" },
  };
  const build = (/** @type {boolean} */ withPractice) => {
    const hono = new Hono();
    hono.route(
      "/mcp/me",
      createPersonalMcpRouter({
        verifier,
        config,
        registerTools: registerBaseline,
        limits: { ipMax: Number.MAX_SAFE_INTEGER, tokenMax: Number.MAX_SAFE_INTEGER },
        ...(withPractice && practice ? { practice } : {}),
      }),
    );
    return hono;
  };
  const grant = (userId, { scopes = [...BASELINE, READ], clientId = CHATGPT } = {}) => {
    const token = `tok-${seq++}`;
    tokens.set(token, { token: "x", clientId, scopes, extra: { userId } });
    return token;
  };
  return {
    bank,
    service,
    practice,
    app: build(true),
    plain: build(false),
    grant,
    expire: (/** @type {string} */ token) => tokens.delete(token),
    allowlist,
    logs,
  };
}

/** How each era's client reports the HTTP 403 `insufficient_scope` answer. */
const STEP_UP = /403|insufficient.scope/i;
const call = (client, name, args) => client.callTool({ name, arguments: args });
const text = (r) => r.content?.[0]?.text ?? "";
/** A call that may be refused at the HTTP layer: the result, or `{ thrown }` with the transport's error. */
const attempt = (p) =>
  p.then(
    (x) => x,
    (/** @type {any} */ err) => ({ thrown: String(err?.message ?? err) }),
  );

/**
 * A call the SDK refused on its input schema: the transport threw, or the result is an error whose only text names the
 * validation and which carries no refusal code of the handler (`structuredContent.error.code`).
 * @param {any} r
 */
const isSchemaError = (r) =>
  r.thrown !== undefined ||
  (r.isError === true &&
    r.structuredContent?.error?.code === undefined &&
    /invalid|validation|mode/i.test(text(r)));

/** Every response of one client session against `app`, as the bytes and status the wire carried. */
async function wire(app, era, bearer) {
  /** @type {Array<{ status: number, headers: [string, string][], body: string }>} */
  const seen = [];
  const recording = {
    request: async (/** @type {string} */ url, /** @type {any} */ init) => {
      const res = await app.request(url, init);
      seen.push({ status: res.status, headers: [...res.headers], body: await res.clone().text() });
      return res;
    },
  };
  const client = await ERAS[era](recording, URL_, bearer);
  await attempt(client.listTools());
  await attempt(client.listResources());
  await attempt(client.readResource({ uri: SESSION_APP_URI }));
  await attempt(client.readResource({ uri: "ui://probe/1.0.0" }));
  await attempt(call(client, "academy_get_session", { courseId: "course-one" }));
  await attempt(call(client, "academy_session_results", { sessionId: randomUUID() }));
  await attempt(call(client, "probe", {}));
  await client.close();
  return seen;
}

/** One raw legacy JSON-RPC POST, for what the router answers before any SDK runs. */
async function rawPost(app, bearer, message) {
  const res = await appFetch(app)(URL_, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...message }),
  });
  return { status: res.status, www: res.headers.get("www-authenticate"), body: await res.text() };
}

for (const era of /** @type {const} */ (["legacy", "modern"])) {
  describe(`practice tools, ${era} era`, () => {
    it("gives the tools and the view to the pilot only; everyone else sees the baseline", async () => {
      const pilot = await account();
      const other = await account();
      const t = setup({ user: pilot });
      await consent(pilot, [...BASELINE, READ]);
      const p = await ERAS[era](t.app, URL_, t.grant(pilot));
      const names = (await p.listTools()).tools.map((x) => x.name).sort();
      assert.deepEqual(names, ["academy_get_session", "academy_session_results", "probe"], "no write tool");
      const views = (await p.listResources()).resources.map((r) => r.uri).sort();
      assert.deepEqual(views, [SESSION_APP_URI, "ui://probe/1.0.0"]);
      const read = await p.readResource({ uri: SESSION_APP_URI });
      assert.match(read.contents[0].text, /<html/i);

      // An account whose GitHub login is the pilot's id is still another account.
      const namesake = await account(pilot);
      for (const [label, token] of [
        ["another account", t.grant(other)],
        ["an account with the pilot's id as its login", t.grant(namesake)],
        ["the pilot on another ChatGPT client id", t.grant(pilot, { clientId: `${CHATGPT}?x` })],
        [
          "the pilot on another client",
          t.grant(pilot, { clientId: "https://claude.ai/oauth/x-client-metadata" }),
        ],
      ]) {
        const viaTools = await (await ERAS[era](t.app, URL_, token)).listTools();
        assert.deepEqual(
          viaTools.tools.map((x) => x.name),
          ["probe"],
          label,
        );
      }
    });

    // Control: make `resolve` answer true for every authenticated request (the eligible builder for everyone); every
    // row below then differs from the baseline.
    it("T3: every non-eligible request is byte-identical to the build with every pilot value unset", async () => {
      const pilot = await account();
      const other = await account();
      await consent(pilot, [...BASELINE, READ]);
      await consent(other, [...BASELINE, READ]);
      const unset = setup({ unset: true });
      const baseline = async (/** @type {string} */ who) => wire(unset.app, era, unset.grant(who));
      const plainOf = async (/** @type {string} */ who) => wire(unset.plain, era, unset.grant(who));
      const expected = await baseline(other);
      assert.ok(expected.length >= 7, "the transcript saw every exchange");
      assert.deepEqual(
        await plainOf(other),
        expected,
        "READ on with no pilot value is the build without the tools",
      );
      assert.deepEqual(await baseline(pilot), expected, "the pilot's own account on the baseline build");

      /** @type {Array<[string, ReturnType<typeof setup>, string, { clientId?: string }]>} */
      const rows = [
        ["another account", setup({ user: pilot }), other, {}],
        ["the pilot on another client", setup({ user: pilot }), pilot, { clientId: `${CHATGPT}?x` }],
        [
          "the pilot pair before the window",
          setup({ user: pilot, now: new Date("2026-12-08T23:59:59.999Z") }),
          pilot,
          {},
        ],
        [
          "the pilot pair after the window",
          setup({ user: pilot, now: new Date("2027-01-08T00:00:00.000Z") }),
          pilot,
          {},
        ],
        ["the pilot pair, the list missing", setup({ user: pilot, listState: "missing" }), pilot, {}],
        ["the pilot pair, the list invalid", setup({ user: pilot, listState: "invalid" }), pilot, {}],
      ];
      for (const [label, t, who, opts] of rows) {
        // The pilot on another client: the baseline is that client's transcript, which differs from ChatGPT's in nothing.
        assert.deepEqual(await wire(t.app, era, t.grant(who, opts)), expected, label);
      }
      // The detector can fail: the eligible pair is not the baseline.
      const eligible = setup({ user: pilot });
      assert.notDeepEqual(await wire(eligible.app, era, eligible.grant(pilot)), expected);
    });

    it("reads a session on the mcp channel with no bank text in `content`", async () => {
      const pilot = await account();
      const t = setup({ user: pilot });
      await consent(pilot, [...BASELINE, READ]);
      const { snapshot } = await t.service.start(pilot, {
        courseId: "course-one",
        idempotencyKey: randomUUID(),
        size: 3,
      });
      const c = await ERAS[era](t.app, URL_, t.grant(pilot));
      const r = await call(c, "academy_get_session", { sessionId: snapshot.sessionId });
      assert.ok(succeeded(r), text(r));
      assert.equal(r.structuredContent.snapshot.sessionId, snapshot.sessionId);
      assert.ok(r.structuredContent.snapshot.currentItem.stem.length > 0);
      assert.equal(text(r).includes("Synthetic"), false, "content carries no question text");
      assert.equal(r._meta[COURSE_KEY].id, "course-one");
      assert.equal(r._meta["ai.mctl.academy/answerable"], undefined, "read-only card");
    });

    it("step-up: a token or consent without practice.read is refused with HTTP 403 before the call runs", async () => {
      const pilot = await account();
      const t = setup({ user: pilot });
      await consent(pilot, [...BASELINE, READ]);
      // No practice scope on the token.
      const noScope = await ERAS[era](t.app, URL_, t.grant(pilot, { scopes: BASELINE }));
      const need = await attempt(call(noScope, "academy_get_session", { courseId: "course-one" }));
      assert.match(need.thrown ?? "", STEP_UP, JSON.stringify(need));
      const view = await attempt(noScope.readResource({ uri: SESSION_APP_URI }));
      assert.match(view.thrown ?? "", STEP_UP, "the view checks the effective scopes too");
      // The token has the scope but the stored consent does not.
      const lonely = await account();
      const tl = setup({ user: lonely });
      await consent(lonely, BASELINE);
      const noConsent = await ERAS[era](tl.app, URL_, tl.grant(lonely));
      const r = await attempt(call(noConsent, "academy_get_session", { courseId: "course-one" }));
      assert.match(r.thrown ?? "", STEP_UP, JSON.stringify(r));
      const consentView = await attempt(noConsent.readResource({ uri: SESSION_APP_URI }));
      assert.match(consentView.thrown ?? "", STEP_UP, "the view checks the stored consent too");
      // The baseline tool of the same connection is unaffected.
      assert.equal(text(await call(noConsent, "probe", {})), "probe");
    });

    it("the content gate: an unlisted item, an empty list or a changed text sends nothing and records nothing", async () => {
      {
        const pilot = await account();
        const t = setup({ user: pilot, permit: "none" });
        await consent(pilot, [...BASELINE, READ]);
        const { snapshot } = await t.service.start(pilot, {
          courseId: "course-one",
          idempotencyKey: randomUUID(),
        });
        const c = await ERAS[era](t.app, URL_, t.grant(pilot));
        // A loaded list that permits none of these items.
        t.allowlist.entries.set("q-zzzzzzzzzzzz", `sha256:${"0".repeat(64)}`);
        const r = await call(c, "academy_get_session", { sessionId: snapshot.sessionId });
        assert.equal(r.isError, undefined);
        assert.deepEqual(r.structuredContent, { error: { code: "content_not_permitted" } });
        assert.equal(JSON.stringify(r).includes("Synthetic"), false);
        const res = await call(c, "academy_session_results", { sessionId: snapshot.sessionId });
        assert.equal(res.structuredContent.error.code, "content_not_permitted");
      }
      const pilot = await account();
      const t = setup({ user: pilot });
      await consent(pilot, [...BASELINE, READ]);
      const { snapshot } = await t.service.start(pilot, {
        courseId: "course-one",
        idempotencyKey: randomUUID(),
      });
      const ids = (
        await pool.query(`SELECT question_id FROM academy_session_item WHERE session_id = $1`, [
          snapshot.sessionId,
        ])
      ).rows.map((x) => x.question_id);
      const c = await ERAS[era](t.app, URL_, t.grant(pilot));
      const last = ids[ids.length - 1];
      const listed = t.allowlist.entries.get(last);
      t.allowlist.entries.delete(last);
      assert.equal(
        (await call(c, "academy_get_session", { sessionId: snapshot.sessionId })).structuredContent.error
          .code,
        "content_not_permitted",
        "one unlisted item among the session's items refuses the whole session",
      );
      // Control: drop the digest comparison from isPermittedEntry; this row then passes the gate.
      t.allowlist.entries.set(last, `sha256:${"0".repeat(64)}`);
      assert.equal(
        (await call(c, "academy_get_session", { sessionId: snapshot.sessionId })).structuredContent.error
          .code,
        "content_not_permitted",
        "a digest that no longer matches the text",
      );
      t.allowlist.entries.set(last, /** @type {string} */ (listed));
      assert.ok(
        readsSession(
          await call(c, "academy_get_session", { sessionId: snapshot.sessionId }),
          snapshot.sessionId,
        ),
      );
    });

    it("results carry the summary, the outcome and the stem of each item, and nothing else of the bank", async () => {
      const pilot = await account();
      const t = setup({ user: pilot });
      await consent(pilot, [...BASELINE, READ]);
      const { snapshot } = await t.service.start(pilot, {
        courseId: "course-one",
        idempotencyKey: randomUUID(),
        size: 2,
      });
      const item = snapshot.currentItem;
      await t.service.submit(pilot, {
        sessionId: snapshot.sessionId,
        expectedSessionVersion: snapshot.sessionVersion,
        questionId: item.questionId,
        questionRevision: item.questionRevision,
        action: "answer",
        optionId: "a",
        idempotencyKey: randomUUID(),
      });
      const c = await ERAS[era](t.app, URL_, t.grant(pilot));
      const r = await call(c, "academy_session_results", { sessionId: snapshot.sessionId, limit: 10 });
      assert.ok(readsSession(r, snapshot.sessionId), text(r));
      const body = JSON.stringify(r);
      for (const leak of [
        "Synthetic option",
        "Synthetic explanation",
        "Synthetic excerpt",
        "example.test",
        "correctOptionId",
        "explanation",
        "excerpt",
      ]) {
        assert.equal(body.includes(leak), false, leak);
      }
      const first = r.structuredContent.items[0];
      assert.deepEqual(Object.keys(first).sort(), ["correct", "position", "questionId", "stem"]);
      assert.equal(r.structuredContent.items[1].status, "unanswered");
      assert.equal(r.structuredContent.summary.counts.answered, 1);
    });

    it("another learner's session is not found, a mock cannot be named, and a write tool does not exist", async () => {
      const pilot = await account();
      const owner = await account();
      const t = setup({ user: pilot });
      await consent(pilot, [...BASELINE, READ]);
      const { snapshot } = await t.service.start(owner, {
        courseId: "course-one",
        idempotencyKey: randomUUID(),
      });
      const c = await ERAS[era](t.app, URL_, t.grant(pilot));
      const r = await call(c, "academy_get_session", { sessionId: snapshot.sessionId });
      assert.equal(r.structuredContent.error.code, "not_found");
      assert.equal(JSON.stringify(r).includes(snapshot.sessionId), false);
      const mock = await attempt(
        call(c, "academy_get_session", { courseId: "course-one", mode: "mock_exam" }),
      );
      assert.ok(isSchemaError(mock), `a mock mode is refused by the schema: ${JSON.stringify(mock)}`);
      for (const name of ["academy_start_session", "academy_submit_answer", "academy_finish_session"]) {
        const w = await attempt(call(c, name, {}));
        assert.ok(refused(w), name);
      }
    });

    // Controls: compute the phase at boot (the window end is then never seen); cache the effective scopes per
    // connection (the narrowed and revoked consents are then never seen).
    it("T4: one connection, a mutable clock, a mutated consent and an expired token; every call checks again", async () => {
      const pilot = await account();
      let clock = new Date("2027-01-07T23:59:59.999Z");
      const t = setup({ user: pilot, now: () => clock });
      await consent(pilot, [...BASELINE, READ]);
      const { snapshot } = await t.service.start(pilot, {
        courseId: "course-one",
        idempotencyKey: randomUUID(),
      });
      const token = t.grant(pilot);
      const c = await ERAS[era](t.app, URL_, token);
      const read = () => attempt(call(c, "academy_get_session", { sessionId: snapshot.sessionId }));
      assert.ok(readsSession(await read(), snapshot.sessionId));

      // The consent narrowed between two calls of the same connection: the next call is refused.
      await pool.query(`UPDATE "oauthConsent" SET scopes = $2 WHERE "userId" = $1`, [
        pilot,
        JSON.stringify(BASELINE),
      ]);
      assert.match((await read()).thrown ?? "", STEP_UP, "consent narrowed");
      // Revoked: the row is gone.
      await pool.query(`DELETE FROM "oauthConsent" WHERE "userId" = $1`, [pilot]);
      assert.match((await read()).thrown ?? "", STEP_UP, "consent revoked");
      // Unlisting after a consent change is not this adapter's job: the tokens here live in memory, while in the
      // server the revocation triggers of the oauth-revocation migration revoke the pair's tokens on a narrowing or a
      // deletion, so the next request is a 401 and lists nothing ("T4 (reads): a narrowed or revoked consent unlists",
      // below, with the real bearer verifier). What this test pins is that the adapter itself refuses the call on the
      // very next request, whatever the token says.
      await consent(pilot, [...BASELINE, READ]);
      assert.ok(readsSession(await read(), snapshot.sessionId), "consent given again");

      // The window ends between two calls of the same connection: refused, and the tools are unlisted.
      clock = new Date("2027-01-08T00:00:00.000Z");
      const r = await read();
      assert.ok(refused(r));
      assert.equal(JSON.stringify(r).includes("Synthetic"), false);
      assert.deepEqual(
        (await c.listTools()).tools.map((x) => x.name),
        ["probe"],
      );

      // Expired: the bearer no longer verifies, so the next call fails at the bearer check.
      clock = new Date("2027-01-07T12:00:00.000Z");
      assert.ok(readsSession(await read(), snapshot.sessionId), "inside the window again");
      t.expire(token);
      assert.match((await read()).thrown ?? "", /401|invalid_token/, "token expired");
    });

    it("T13 (reads): annotations, visibility, content templates and the course key, also on not_found", async () => {
      const pilot = await account();
      const t = setup({ user: pilot });
      await consent(pilot, [...BASELINE, READ]);
      const c = await ERAS[era](t.app, URL_, t.grant(pilot));
      const tools = Object.fromEntries((await c.listTools()).tools.map((x) => [x.name, x]));
      // design.md "Tools": get is model- and app-visible, results app only; both read-only and not destructive.
      // Control: make results model-visible.
      assert.deepEqual(tools.academy_get_session._meta.ui, {
        resourceUri: SESSION_APP_URI,
        visibility: ["model", "app"],
      });
      assert.deepEqual(tools.academy_session_results._meta.ui, { visibility: ["app"] });
      for (const name of PILOT_TOOLS) {
        assert.deepEqual(tools[name].annotations, READ_ONLY, name);
        assert.equal(tools[name].annotations.readOnlyHint, true, name);
        assert.equal(tools[name].annotations.destructiveHint, false, name);
        assert.deepEqual(tools[name]._meta.securitySchemes[0].scopes, [...BASELINE, READ], name);
      }
      const title = t.bank.getCourse("course-one").title;

      // No session of the course yet: a result, not an error, so a host that renders no view for an error (ChatGPT)
      // still shows the card; `snapshot` is null and the course key is there, so the view can start the first
      // session from it. Controls: answer it as the not_found refusal (isNoOpenSession in mcp-tools.mjs); omit the
      // course key.
      const none = await call(c, "academy_get_session", { courseId: "course-one" });
      assert.equal(none.isError, undefined);
      assert.deepEqual(none.structuredContent, { snapshot: null });
      assert.deepEqual(none.content, [{ type: "text", text: NO_OPEN_SESSION_CONTENT }]);
      assert.equal(
        text(none),
        "No practice session is open. The learner can start one in the practice card.",
      );
      assert.deepEqual(none._meta[COURSE_KEY], { id: "course-one", title });
      assert.equal(none._meta["ai.mctl.academy/answerable"], undefined);
      // A session id that names nothing is still the refusal: the card reads it as "that session no longer exists".
      const gone = await call(c, "academy_get_session", { sessionId: randomUUID() });
      assert.equal(gone.isError, undefined);
      assert.equal(gone.structuredContent.error.code, "not_found");
      assert.equal(text(gone), '{"error":{"code":"not_found"}}');

      const { snapshot } = await t.service.start(pilot, {
        courseId: "course-one",
        idempotencyKey: randomUUID(),
        size: 2,
      });
      // Control: put the payload JSON in `content`.
      const got = await call(c, "academy_get_session", { sessionId: snapshot.sessionId });
      assert.deepEqual(got.content, [{ type: "text", text: CONTENT_TEMPLATES.academy_get_session }]);
      assert.equal(text(got), "Practice session state. Open it in the practice card.");
      assert.deepEqual(got._meta[COURSE_KEY], { id: "course-one", title });
      assert.equal(got._meta["ai.mctl.academy/answerable"], undefined);
      const res = await call(c, "academy_session_results", { sessionId: snapshot.sessionId });
      assert.deepEqual(res.content, [{ type: "text", text: "Practice session results." }]);
      assert.equal(res._meta?.[COURSE_KEY], undefined, "results carry no course key");
      assert.equal(res._meta?.["ai.mctl.academy/answerable"], undefined);
    });

    // Controls: add the learner id to the timing line; drop the `invalid_params` line of the step-up (mcp-tools.mjs,
    // challengeFor), and the schema-invalid call then has none.
    it("T15: one timing line per pilot call, and no pilot log line carries an id, argument, question or token", async () => {
      const pilot = await account();
      const t = setup({ user: pilot });
      await consent(pilot, [...BASELINE, READ]);
      const { snapshot } = await t.service.start(pilot, {
        courseId: "course-one",
        idempotencyKey: randomUUID(),
        size: 2,
      });
      const token = t.grant(pilot);
      const narrow = t.grant(pilot, { scopes: BASELINE });
      const c = await ERAS[era](t.app, URL_, token);
      const before = t.logs.length;
      await call(c, "academy_get_session", { sessionId: snapshot.sessionId });
      await call(c, "academy_session_results", { sessionId: snapshot.sessionId });
      await call(c, "academy_get_session", { sessionId: randomUUID() });
      await call(c, "probe", {});
      // A schema error (R10): refused by the SDK before the handler, still one line.
      const named = await attempt(
        call(c, "academy_get_session", { courseId: "course-one", mode: "mock_exam" }),
      );
      assert.ok(isSchemaError(named), JSON.stringify(named));
      await attempt(
        call(await ERAS[era](t.app, URL_, narrow), "academy_get_session", { courseId: "course-one" }),
      );
      const lines = t.logs.slice(before);
      assert.equal(lines.length, 5, lines.join("\n"));
      const parsed = lines.map((l) => JSON.parse(l));
      for (const line of parsed) {
        assert.deepEqual(Object.keys(line), ["event", "tool", "outcome", "ms"]);
        assert.equal(line.event, "academy_mcp_pilot");
        assert.ok(PILOT_TOOLS.includes(line.tool));
        assert.equal(typeof line.ms, "number");
      }
      assert.deepEqual(
        parsed.map((l) => [l.tool, l.outcome]),
        [
          ["academy_get_session", "ok"],
          ["academy_session_results", "ok"],
          ["academy_get_session", "not_found"],
          ["academy_get_session", "invalid_params"],
          ["academy_get_session", "insufficient_scope"],
        ],
      );
      const stem = snapshot.currentItem.stem;
      for (const line of t.logs) {
        for (const secret of [
          pilot,
          CHATGPT,
          snapshot.sessionId,
          token,
          narrow,
          stem,
          "Synthetic",
          "q-synth",
          "mock_exam",
          "course-one",
        ]) {
          assert.equal(line.includes(secret), false, `a pilot log line carries ${secret}: ${line}`);
        }
      }
    });
  });
}

// T4's "and unlists the tools" for a consent change, end to end: the real bearer verifier on this database, a token
// row of the pilot pair, and the oauth-revocation migration's triggers, which revoke the pair's tokens when the consent
// is narrowed or deleted; a deleted consent also fails the verifier's own consent EXISTS. The adapter's own eligibility
// does not read the consent, so it is the refused token that unlists. Product-side controls, each run once: let
// createBearerVerifier cache its verdict per token (all four rows red); drop the triggers academy_oauth_consent_narrowed
// and academy_oauth_consent_deleted in the throwaway database (the narrowed rows red) and also remove the verifier's
// consent EXISTS (the revoked rows red too). The tools then stay listed on the same connection.
describe("T4 (reads): a narrowed or revoked consent unlists the tools on the next request", () => {
  /** @type {Array<[string, (pilot: string) => Promise<unknown>]>} */
  const changes = [
    [
      "narrowed",
      (pilot) =>
        pool.query(`UPDATE "oauthConsent" SET scopes = $2 WHERE "userId" = $1`, [
          pilot,
          JSON.stringify(BASELINE),
        ]),
    ],
    ["revoked", (pilot) => pool.query(`DELETE FROM "oauthConsent" WHERE "userId" = $1`, [pilot])],
  ];
  for (const era of /** @type {const} */ (["legacy", "modern"])) {
    for (const [label, change] of changes) {
      it(`${era} era, consent ${label}: the next tools/list is a 401 and lists nothing`, async () => {
        const pilot = await account();
        await consent(pilot, [...BASELINE, READ]);
        const codeId = await insertGrant(pool, pilot, CHATGPT);
        const bearer = `syn${randomUUID().replace(/-/g, "")}`;
        await pool.query(
          `INSERT INTO "oauthAccessToken" (id, token, "clientId", "userId", "authorizationCodeId", resources,
             "expiresAt", "createdAt", scopes)
           VALUES ($1, $2, $3, $4, $5, $6, now() + interval '15 minutes', now(), $7)`,
          [
            randomUUID(),
            hashBearer(bearer),
            CHATGPT,
            pilot,
            codeId,
            JSON.stringify([URL_]),
            JSON.stringify([...BASELINE, READ]),
          ],
        );
        const t = setup({ user: pilot, verifier: createBearerVerifier({ pool, resource: URL_ }) });
        const c = await ERAS[era](t.app, URL_, bearer);
        assert.deepEqual((await c.listTools()).tools.map((x) => x.name).sort(), [
          "academy_get_session",
          "academy_session_results",
          "probe",
        ]);
        await change(pilot);
        const listed = await attempt(c.listTools());
        assert.match(listed.thrown ?? "", /401|invalid_token|unauthorized/i, JSON.stringify(listed));
        assert.equal(listed.tools, undefined);
      });
    }
  }
});

describe("T12 (reads): the mock policy on", () => {
  // Control: pass channel `web` from the adapter (mcp-tools.mjs); the mock is then served.
  for (const era of /** @type {const} */ (["legacy", "modern"])) {
    // The read phase has no start, so "resume" here is the get by course: it looks for the practice session of the
    // course, finds none and says so, with no snapshot. The start's resume of a mock is a write-phase case (PR5).
    it(`${era} era: a mock session reached by id answers mode_not_available, and by course is never served`, async () => {
      const bank = mockBankOf([courseM()]);
      const service = mockService(pool, bank);
      const pilot = await account();
      const t = setup({ user: pilot, runtime: { service, bank, course: "course-m" } });
      await consent(pilot, [...BASELINE, READ]);
      const { snapshot } = await service.start(pilot, startMock(randomUUID()));
      assert.equal(snapshot.mode, "mock_exam");
      const c = await ERAS[era](t.app, URL_, t.grant(pilot));
      const byId = await call(c, "academy_get_session", { sessionId: snapshot.sessionId });
      assert.equal(byId.isError, undefined);
      assert.equal(byId.structuredContent.error.code, "mode_not_available");
      assert.equal(byId.structuredContent.snapshot, undefined);
      // By course, the mock is not a practice session of it: no open session, answered as such.
      const byCourse = await call(c, "academy_get_session", { courseId: "course-m" });
      assert.equal(byCourse.isError, undefined);
      assert.deepEqual(byCourse.structuredContent, { snapshot: null });
      for (const r of [byId, byCourse])
        assert.equal(JSON.stringify(r).includes(snapshot.currentItem.stem), false);
      const res = await call(c, "academy_session_results", { sessionId: snapshot.sessionId });
      assert.equal(res.structuredContent.error.code, "mode_not_available");
      // A mock cannot even be named: `mode: "mock_exam"` is a schema error, refused before the handler runs, so it is
      // neither the service's `not_found` (no practice session of the course) nor its `mode_not_available`.
      // Control: allow mock_exam in SCHEMAS.academy_get_session.mode (mcp-tools.mjs).
      const named = await attempt(
        call(c, "academy_get_session", { courseId: "course-m", mode: "mock_exam" }),
      );
      assert.ok(isSchemaError(named), `a mock mode is a schema error: ${JSON.stringify(named)}`);
      assert.equal(JSON.stringify(named).includes(snapshot.currentItem.stem), false);
    });
  }
});

describe("T13 (reads): a get by another course carries no course key", () => {
  // Every other T13 row requests the list's own course, so this is the row that tells the two apart: the key is
  // never the requested course, and a refusal for another course offers no Start for the list's course.
  // Controls: take the course key from args.courseId (courseMeta in mcp-tools.mjs); drop `other` in handler.
  it("a get by another course answers not_found with no course key and no answerable flag", async () => {
    const bank = mockBankOf([courseM(), mockCourse("course-n", [{ need: 1, bank: 2 }])]);
    const service = createSessionService({ pool, bank, random: seeded(5) });
    const pilot = await account();
    const t = setup({ user: pilot, runtime: { service, bank, course: "course-m" } });
    await consent(pilot, [...BASELINE, READ]);
    const c = await ERAS.modern(t.app, URL_, t.grant(pilot));
    // Not the null-snapshot result: that would draw a card offering Start for course-m to a caller who asked about
    // course-n. Control: drop the course comparison from isNoOpenSession (mcp-tools.mjs).
    const r = await call(c, "academy_get_session", { courseId: "course-n" });
    assert.equal(r.isError, undefined);
    assert.equal(r.structuredContent.error.code, "not_found");
    assert.equal(r._meta?.[COURSE_KEY], undefined);
    assert.equal(r._meta?.["ai.mctl.academy/answerable"], undefined);
  });
});

describe("the router's step-up and the consent read", () => {
  it("the 403 challenge names the union of the baseline, the consented and the required scopes", async () => {
    const pilot = await account();
    const t = setup({ user: pilot });
    // Consented to something beyond the baseline, but not to practice.read.
    await consent(pilot, [...BASELINE, "academy:practice.write"]);
    const token = t.grant(pilot, { scopes: BASELINE });
    // A variant spelling of the view's URI reaches the same resource in the SDK (it resolves `new URL(uri)`), so it
    // meets the same step-up. Control: compare the raw `params.uri` with SESSION_APP_URI.
    for (const message of [
      { method: "tools/call", params: { name: "academy_get_session", arguments: {} } },
      { method: "resources/read", params: { uri: SESSION_APP_URI } },
      { method: "resources/read", params: { uri: SESSION_APP_URI.replace("ui:", "UI:") } },
      { method: "resources/read", params: { uri: ` ${SESSION_APP_URI}` } },
    ]) {
      const r = await rawPost(t.app, token, message);
      assert.equal(r.status, 403, message.method);
      assert.equal(JSON.parse(r.body).error, "insufficient_scope");
      assert.equal(
        r.www,
        `Bearer error="insufficient_scope", scope="academy:progress.read offline_access academy:practice.write academy:practice.read", resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp/me"`,
      );
    }
    // A baseline call of the same request shape is not stepped up.
    const probe = await rawPost(t.app, token, {
      method: "tools/call",
      params: { name: "probe", arguments: {} },
    });
    assert.equal(probe.status, 200);
    // Nor is anyone who is not the pilot pair: they get the baseline answer to an unknown tool.
    const other = await account();
    const o = await rawPost(t.app, t.grant(other, { scopes: BASELINE }), {
      method: "tools/call",
      params: { name: "academy_get_session", arguments: {} },
    });
    assert.equal(o.status, 200);
  });

  // The database's consent rule reads one row as one consent, so the required scopes split across two rows of the pair
  // are not a consent to them. Control: decide coverage over the union of the rows (scopesOf in mcp-tools.mjs).
  it("required scopes split across two consent rows are not covered: the call is stepped up", async () => {
    const pilot = await account();
    const t = setup({ user: pilot });
    await consent(pilot, BASELINE);
    await consent(pilot, [READ]);
    const r = await rawPost(t.app, t.grant(pilot), {
      method: "tools/call",
      params: { name: "academy_get_session", arguments: {} },
    });
    assert.equal(r.status, 403);
    assert.equal(JSON.parse(r.body).error, "insufficient_scope");
    // One row that holds them all is a consent, and the same request passes.
    await consent(pilot, [...BASELINE, READ]);
    const ok = await rawPost(t.app, t.grant(pilot), {
      method: "tools/call",
      params: { name: "academy_get_session", arguments: {} },
    });
    assert.equal(ok.status, 200);
  });

  it("a consent that cannot be read is a 503, never a pass and never a challenge", async () => {
    const pilot = await account();
    const failing = { query: async () => Promise.reject(new Error("db down")) };
    const t = setup({ user: pilot, authPool: failing });
    const r = await rawPost(t.app, t.grant(pilot), {
      method: "tools/call",
      params: { name: "academy_get_session", arguments: {} },
    });
    assert.equal(r.status, 503);
    assert.equal(r.www, null);
    assert.equal(r.body.includes("db down"), false);
    // The refused call still has its one timing line (R28), as `unavailable`, and nothing else of it is logged.
    // Control: no timing line on the step-up's failed consent read.
    const timings = t.logs.filter((l) => l.includes('"event":"academy_mcp_pilot"')).map((l) => JSON.parse(l));
    assert.deepEqual(
      timings.map(({ tool, outcome }) => ({ tool, outcome })),
      [{ tool: "academy_get_session", outcome: "unavailable" }],
    );
    assert.equal(typeof timings[0].ms, "number");
  });
});

it("the per-learner limit answers like a limiter", async () => {
  // Exactly one id is the pilot, so a second learner can never share this adapter's counter: the per-learner keying
  // (createPracticeMcp's `windows`, keyed by userId) is not observable through the adapter, and this test pins only
  // the limit itself. The limit is the owner's default, kept and recorded as an amendment note on #746.
  const a = await account();
  const t = setup({ user: a });
  await consent(a, [...BASELINE, READ]);
  const ca = await ERAS.legacy(t.app, URL_, t.grant(a));
  let last;
  for (let n = 0; n < LEARNER_LIMIT.max + 1; n += 1)
    last = await call(ca, "academy_get_session", { courseId: "course-one" });
  assert.equal(last.isError, true);
  assert.match(text(last), /429/);
  assert.equal(last.structuredContent, undefined);
});

// The check is required, so no future caller can serve the document unchecked. Control: give `refusal` a default of
// "no check" in session-widget.mjs (the registration then succeeds).
test("the view cannot be registered without its per-read check", () => {
  const server = new McpServer({ name: "probe", version: "0.0.0" });
  assert.throws(
    () => registerSessionWidget(/** @type {any} */ (server), /** @type {any} */ (undefined)),
    TypeError,
  );
});

// The view's own per-read check (R18), called directly: the router's 403 answers first in every request above, so this
// is the only test that reaches the check, which guards a consent that changes between the router's read and the SDK's
// dispatch. A refusal is an error carrying its own code, so a consent that could not be read is `unavailable`, never a
// scope verdict. Control: make the view skip its check (`const code = null` in session-widget.mjs); every refused row
// then returns the document.
test("the view's per-read check: each refusal throws its own code, never the document", async () => {
  const PILOT_ID = "view-pilot";
  let clock = INSIDE;
  /** @type {() => Promise<string[][]>} */
  let consented = async () => [[...BASELINE, READ]];
  const practice = createPracticeMcp({
    runtime: () => ({ service: {}, bank: { getCourse: () => undefined } }),
    pilot: readPilotConfig(PILOT_ENV(PILOT_ID)),
    allowlist: { state: "loaded", course: "course-one", entries: new Map([["q-000000000000", "sha256:x"]]) },
    consentRows: () => consented(),
    gate: () => {},
    outdated: () => false,
    log: () => {},
    now: () => clock,
  });
  /** @type {any} */
  let read;
  practice.register(
    /** @type {any} */ ({
      registerTool: () => {},
      registerResource: (
        /** @type {string} */ _n,
        /** @type {string} */ _u,
        /** @type {any} */ _m,
        /** @type {any} */ cb,
      ) => {
        read = cb;
      },
    }),
  );
  const extra = (/** @type {string[]} */ scopes, userId = PILOT_ID) => ({
    authInfo: { token: "x", clientId: CHATGPT, scopes, extra: { userId } },
  });
  const outcome = async (/** @type {any} */ e) => {
    try {
      const r = await read(new URL(SESSION_APP_URI), e);
      return r.contents[0].text === SESSION_APP_HTML ? "document" : "other";
    } catch (err) {
      return String(/** @type {any} */ (err).message);
    }
  };
  assert.equal(await outcome(extra([...BASELINE, READ])), "document", "the control row");
  assert.equal(await outcome(extra(BASELINE)), "insufficient_scope", "the token lacks practice.read");
  consented = async () => [BASELINE];
  assert.equal(await outcome(extra([...BASELINE, READ])), "insufficient_scope", "the consent was narrowed");
  // The required scopes split across two consent rows of the pair: no single row holds them, so they are not covered.
  // Control: decide coverage over the union of the rows (scopesOf in mcp-tools.mjs).
  consented = async () => [["academy:progress.read", "offline_access"], [READ]];
  assert.equal(await outcome(extra([...BASELINE, READ])), "insufficient_scope", "split across two rows");
  consented = async () => Promise.reject(new Error("db down"));
  assert.equal(await outcome(extra([...BASELINE, READ])), "unavailable", "the consent read failed");
  consented = async () => [[...BASELINE, READ]];
  assert.equal(await outcome(extra([...BASELINE, READ], "someone-else")), "not_available", "another account");
  clock = new Date("2027-01-08T00:00:00.000Z");
  assert.equal(await outcome(extra([...BASELINE, READ])), "not_available", "the window ended");
  assert.equal(await outcome({}), "unauthorized", "no verified identity");
});

// Part of the step-up's scope list is read from the stored consent, so a value that is not an RFC 6749 scope-token
// never reaches the quoted header parameter (a quote or a backslash would break it, CR/LF would make Headers throw).
// Control: join the scopes unfiltered.
test("the 403 challenge keeps only scope-tokens", () => {
  const value = challenge({ publicBaseUrl: BASE }, "insufficient_scope", [
    "academy:progress.read",
    'x"y',
    "a\\b",
    "a\r\nb",
    "two words",
    "",
    READ,
  ]);
  assert.equal(
    value,
    `Bearer error="insufficient_scope", scope="academy:progress.read ${READ}", resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp/me"`,
  );
  assert.doesNotThrow(() => new Headers({ "WWW-Authenticate": value }));
});

// Controls: return the message, or drop the shape checks, in errorFields (mcp-tools.mjs).
test("an unmapped failure's timing fields are its class and a fixed-vocabulary code, never its message", () => {
  const secret = "marked-learner-data";
  class DatabaseError extends Error {}
  const db = Object.assign(new DatabaseError(secret), { code: "40001", detail: secret });
  assert.deepEqual(errorFields(db), { errorClass: "DatabaseError", errorCode: "40001" });
  assert.deepEqual(errorFields(Object.assign(new Error(secret), { code: "ECONNRESET" })), {
    errorClass: "Error",
    errorCode: "ECONNRESET",
  });
  assert.deepEqual(errorFields(new TypeError(secret)), { errorClass: "TypeError" });
  assert.deepEqual(errorFields(Object.assign(new Error(), { code: "57P01" })), {
    errorClass: "Error",
    errorCode: "57P01",
  });
  assert.deepEqual(errorFields(Object.assign(new TypeError(), { code: "ERR_INVALID_ARG_TYPE" })), {
    errorClass: "TypeError",
    errorCode: "ERR_INVALID_ARG_TYPE",
  });
  // A code outside the three vocabularies is dropped, not quoted, even when it has an identifier's shape.
  for (const code of [secret, "LEARNER_123", "learner", "EX", "ERR_", "4000", "400011", 40001]) {
    assert.deepEqual(
      errorFields(Object.assign(new Error(), { code })),
      { errorClass: "Error" },
      String(code),
    );
  }
  // A class that does not read as an error class is `other`, never its name.
  for (const name of [`${secret} with spaces`, "Learner123", "LearnerName", "Object", "error"]) {
    const odd = Object.create({ constructor: { name } });
    assert.deepEqual(errorFields(odd), { errorClass: "other" }, name);
  }
  assert.deepEqual(errorFields({ code: "40001" }), { errorClass: "other", errorCode: "40001" });
  // Something thrown that is not an object, and an object that throws when read.
  assert.deepEqual(errorFields(secret), { errorClass: "string" });
  assert.deepEqual(errorFields(undefined), { errorClass: "undefined" });
  assert.deepEqual(errorFields(null), { errorClass: "object" });
  const hostile = new Proxy(
    {},
    {
      get() {
        throw new Error(secret);
      },
    },
  );
  assert.deepEqual(errorFields(hostile), { errorClass: "unknown" });
  assert.equal(JSON.stringify(errorFields(db)).includes(secret), false);
});

test("the result helpers: success needs a session payload, a refusal needs an observable refusal", () => {
  const ok = {
    content: [{ type: "text", text: "x" }],
    structuredContent: { snapshot: { sessionId: "s-1" } },
  };
  assert.ok(succeeded(ok));
  assert.ok(readsSession(ok, "s-1"));
  assert.equal(readsSession(ok, "s-2"), false);
  for (const snapshot of [null, {}, { sessionId: 7 }])
    assert.equal(succeeded({ structuredContent: { snapshot } }), false);
  const page = { summary: { sessionId: "s-1" }, items: [], nextCursor: null };
  assert.ok(readsSession({ structuredContent: page }, "s-1"));
  assert.equal(readsSession({ structuredContent: page }, "s-2"), false);
  for (const partial of [
    { summary: {}, items: [], nextCursor: null },
    { summary: { sessionId: "s-1" }, nextCursor: null },
    { summary: { sessionId: "s-1" }, items: [] },
    { summary: { sessionId: 7 }, items: [], nextCursor: null },
  ])
    assert.equal(succeeded({ structuredContent: partial }), false, JSON.stringify(partial));
  // Incomplete results are neither a success nor a refusal.
  for (const r of [
    { content: [] },
    { structuredContent: {} },
    { structuredContent: [] },
    { structuredContent: null },
  ]) {
    assert.equal(succeeded(r), false, JSON.stringify(r));
    assert.equal(refused(r), false, JSON.stringify(r));
  }
  const asResult = { structuredContent: { error: { code: "stale_item" }, snapshot: {} } };
  assert.equal(succeeded(asResult), false);
  assert.ok(refused(asResult));
  assert.ok(refused({ isError: true, content: [{ type: "text", text: "429 Too Many Requests" }] }));
  assert.ok(refused({ thrown: "Error: unknown tool" }));
  assert.ok(refused({ thrown: "Error POSTing to endpoint (HTTP 403): insufficient_scope" }));
  assert.ok(refused({ thrown: "Streamable HTTP error: 401 invalid_token" }));
  // A transport failure that names no refusal is not evidence that a gate refused.
  for (const thrown of [
    "TypeError: fetch failed",
    "Error: socket hang up",
    "Request timed out",
    "Unexpected token <",
  ])
    assert.equal(refused({ thrown }), false, thrown);
  assert.equal(succeeded({ ...ok, isError: true }), false);
});

describe("practice open to everyone (ACADEMY_MCP_PRACTICE_OPEN on)", () => {
  /** Long after the pilot window of PILOT_ENV: the open mode has no window. */
  const LATER = new Date("2027-06-01T10:00:00Z");
  const CLAUDE = "https://claude.ai/oauth/academy-client-metadata";

  // Control: return the pilot object from readPilotConfig whatever ACADEMY_MCP_PRACTICE_OPEN says (pilot-config.mjs);
  // with no pilot value set, no account then gets the tools.
  it("any account on a trusted ChatGPT or Claude client gets the tools at any instant; another client does not", async () => {
    const first = await account();
    const second = await account();
    const t = setup({ open: true, now: LATER });
    await consent(first, [...BASELINE, READ]);
    await consent(second, [...BASELINE, READ], CLAUDE);
    for (const [label, token] of [
      ["an account on ChatGPT", t.grant(first)],
      ["another account on Claude", t.grant(second, { clientId: CLAUDE })],
    ]) {
      const names = (await (await ERAS.modern(t.app, URL_, token)).listTools()).tools
        .map((x) => x.name)
        .sort();
      assert.deepEqual(names, ["academy_get_session", "academy_session_results", "probe"], label);
    }
    const untrusted = t.grant(first, { clientId: `${CHATGPT}?x` });
    const names = (await (await ERAS.modern(t.app, URL_, untrusted)).listTools()).tools.map((x) => x.name);
    assert.deepEqual(names, ["probe"], "a client id CIMD would not trust");
  });

  // Controls: keep `other` as a comparison with allowlist.course (mcp-tools.mjs handler); take the course key from the
  // list's course in metaOf; drop the predicate from isNoOpenSession.
  it("every course of the catalogue is served with its own course key; a course it does not list is not", async () => {
    const bank = mockBankOf([courseM(), mockCourse("course-n", [{ need: 1, bank: 2 }])]);
    const service = createSessionService({ pool, bank, random: seeded(5) });
    const learner = await account();
    const t = setup({ open: true, now: LATER, runtime: { service, bank, course: "course-m" } });
    await consent(learner, [...BASELINE, READ]);
    const c = await ERAS.modern(t.app, URL_, t.grant(learner));
    for (const courseId of ["course-m", "course-n"]) {
      const r = await call(c, "academy_get_session", { courseId });
      assert.equal(r.isError, undefined, courseId);
      assert.deepEqual(r.structuredContent, { snapshot: null }, courseId);
      assert.equal(r._meta?.[COURSE_KEY]?.id, courseId);
      assert.equal(r._meta?.[COURSE_KEY]?.title, `Course ${courseId}`);
    }
    const unknown = await call(c, "academy_get_session", { courseId: "course-z" });
    assert.equal(unknown.structuredContent.error.code, "not_found");
    assert.equal(unknown._meta?.[COURSE_KEY], undefined);
    const tools = (await c.listTools()).tools;
    const get = tools.find((x) => x.name === "academy_get_session");
    assert.match(get?.description ?? "", /academy_catalog/);
  });
});
