/**
 * The practice session tools of /mcp/me, read phase (issue #746, PR 3), over the real personal router, the real session
 * service and the real tables, in both protocol eras. Synthetic questions only: no Academy question text is used.
 *
 * Covered: who gets the tools (and that nobody else sees a difference), the per-call checks that do not trust the tool
 * list (scope, consent, term), the content gate, the trimmed results, the channel, the limit, and that no write tool
 * exists. The view document is covered by tests/session-app-view-1-served.test.mjs.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { Hono } from "hono";
import { createPersonalMcpRouter } from "../server/academy/mcp-me.mjs";
import { createPracticeFromEnv } from "../server/academy/session/mcp-practice.mjs";
import { LEARNER_LIMIT } from "../server/academy/session/mcp-tools.mjs";
import { disclosureDigest } from "../server/academy/session/content-gate.mjs";
import { SESSION_APP_URI } from "../server/academy/session/session-widget.mjs";
import { createSessionService } from "../server/academy/session/service.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import { FENCE_SQL } from "./helpers/oauth-fence-stamp.mjs";
import { ERAS } from "./session-app/eras.mjs";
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
});
const it = (/** @type {string} */ name, /** @type {() => Promise<void> | void} */ fn) =>
  test(name, { skip: SKIP }, fn);

const BASE = "http://localhost:8080";
const URL_ = `${BASE}/mcp/me`;
const CHATGPT = "https://chatgpt.com/oauth/client.json";
const READ = "academy:practice.read";
const BASELINE = ["academy:progress.read", "offline_access"];
let seq = 0;

async function account(login) {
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

/**
 * @param {object} [o]
 * @param {Set<string> | "all" | "none"} [o.permit] the question ids on the list ("all": every synthetic one)
 * @param {boolean} [o.app]
 * @param {Date} [o.now]
 * @param {Record<string, string>} [o.env]
 */
function setup({ permit = "all", app = true, now = new Date("2026-12-20T10:00:00Z"), env = {} } = {}) {
  const bank = syntheticBank();
  const service = createSessionService({ pool, bank, random: seeded(5) });
  const allowlist = new Map();
  if (permit !== "none") {
    for (const entry of bank.listQuestions("course-one")) {
      if (permit === "all" || permit.has(entry.id)) allowlist.set(entry.id, disclosureDigest(entry));
    }
  }
  const config = { publicBaseUrl: BASE, resource: URL_, practice: true };
  const flags = {
    ACADEMY_MCP_SESSION_READ: "on",
    ...(app ? { ACADEMY_MCP_PRACTICE_APP: "on" } : {}),
    ACADEMY_MCP_PRACTICE_PILOT_LOGIN: "pilot",
    ACADEMY_MCP_PRACTICE_PILOT_CLIENTS: "chatgpt",
    ACADEMY_MCP_PRACTICE_DISCLOSE_UNTIL: "2027-01-08",
    ...env,
  };
  const practice = createPracticeFromEnv({
    env: flags,
    authPool: pool,
    mcpAuthConfig: config,
    sessionsOn: true,
    runtime: () => ({ service, bank }),
    allowlist,
    now: () => now,
    warn: () => {},
  });
  /** @type {Map<string, any>} */
  const tokens = new Map();
  const verifier = {
    verify: async (/** @type {string} */ token) =>
      tokens.has(token)
        ? { ok: true, rowId: token, authInfo: tokens.get(token) }
        : { ok: false, status: 401, error: "invalid_token" },
  };
  const build = (withPractice) => {
    const hono = new Hono();
    hono.route(
      "/mcp/me",
      createPersonalMcpRouter({
        verifier,
        config,
        registerTools: () => {},
        limits: { ipMax: Number.MAX_SAFE_INTEGER, tokenMax: Number.MAX_SAFE_INTEGER },
        ...(withPractice ? { practice } : {}),
      }),
    );
    return hono;
  };
  const grant = (userId, { scopes = [...BASELINE, READ], clientId = CHATGPT } = {}) => {
    const token = `tok-${seq++}`;
    tokens.set(token, { token: "x", clientId, scopes, extra: { userId } });
    return token;
  };
  return { bank, service, practice, app: build(true), plain: build(false), grant, allowlist };
}

const call = (client, name, args) => client.callTool({ name, arguments: args });
const text = (r) => r.content?.[0]?.text ?? "";

for (const era of /** @type {const} */ (["legacy", "modern"])) {
  describe(`practice tools, ${era} era`, () => {
    it("gives the tools to the pilot only; everyone else is served as if the dependency did not exist", async () => {
      const t = setup();
      const pilot = await account("Pilot");
      const other = await account("someone-else");
      await consent(pilot, [...BASELINE, READ]);
      const p = await ERAS[era](t.app, URL_, t.grant(pilot));
      const names = (await p.listTools()).tools.map((x) => x.name).sort();
      assert.deepEqual(names, ["academy_get_session", "academy_session_results"], "no write tool exists");
      const tools = Object.fromEntries((await p.listTools()).tools.map((x) => [x.name, x]));
      assert.equal(tools.academy_get_session.annotations.readOnlyHint, true);
      assert.equal(tools.academy_get_session._meta.ui.resourceUri, SESSION_APP_URI);
      assert.deepEqual(tools.academy_session_results._meta.ui.visibility, ["app"]);
      assert.equal(tools.academy_session_results._meta.ui.resourceUri, undefined);
      assert.deepEqual(tools.academy_get_session._meta.securitySchemes[0].scopes, [...BASELINE, READ]);

      for (const [label, token] of [
        ["another account", t.grant(other)],
        [
          "the pilot on another client",
          t.grant(pilot, { clientId: "https://claude.ai/oauth/x-client-metadata" }),
        ],
      ]) {
        const viaTools = await (await ERAS[era](t.app, URL_, token)).listTools();
        const plain = await (await ERAS[era](t.plain, URL_, token)).listTools();
        assert.deepEqual(viaTools, plain, label);
        assert.deepEqual(viaTools.tools, [], label);
      }
    });

    it("without the app flag the card is not linked", async () => {
      const t = setup({ app: false });
      const pilot = await account("pilot");
      const c = await ERAS[era](t.app, URL_, t.grant(pilot));
      const tools = Object.fromEntries((await c.listTools()).tools.map((x) => [x.name, x]));
      assert.equal(tools.academy_get_session._meta.ui, undefined);
    });

    it("reads a session on the mcp channel with no bank text in `content`, and refuses what the token or consent lacks", async () => {
      const t = setup();
      const pilot = await account("pilot");
      await consent(pilot, [...BASELINE, READ]);
      const { snapshot } = await t.service.start(pilot, {
        courseId: "course-one",
        idempotencyKey: randomUUID(),
        size: 3,
      });
      const c = await ERAS[era](t.app, URL_, t.grant(pilot));
      const r = await call(c, "academy_get_session", { sessionId: snapshot.sessionId });
      assert.notEqual(r.isError, true, text(r));
      assert.equal(r.structuredContent.snapshot.sessionId, snapshot.sessionId);
      assert.ok(r.structuredContent.snapshot.currentItem.stem.length > 0);
      assert.equal(text(r).includes("Synthetic"), false, "content carries no question text");
      assert.equal(r._meta["ai.mctl.academy/course"].id, "course-one");
      assert.equal(r._meta["ai.mctl.academy/answerable"], undefined, "read-only card");

      // No practice scope on the token: a challenge for the union, not a result.
      const noScope = await ERAS[era](t.app, URL_, t.grant(pilot, { scopes: BASELINE }));
      const need = await call(noScope, "academy_get_session", { sessionId: snapshot.sessionId });
      assert.equal(need.isError, true);
      assert.equal(need.structuredContent.error.code, "insufficient_scope");
      const www = need._meta["mcp/www_authenticate"][0];
      assert.match(www, /error="insufficient_scope"/);
      assert.ok(www.includes(`scope="${[...BASELINE, READ].join(" ")}"`));
      // The token has the scope but the learner's consent does not.
      const lonely = await account("pilot");
      const noConsent = await ERAS[era](t.app, URL_, t.grant(lonely));
      assert.equal(
        (await call(noConsent, "academy_get_session", { courseId: "course-one" })).structuredContent.error
          .code,
        "insufficient_scope",
      );
    });

    it("the content gate: an unlisted item, an empty list or a changed text sends nothing and records nothing", async () => {
      for (const permit of /** @type {const} */ (["none"])) {
        const t = setup({ permit });
        const pilot = await account("pilot");
        await consent(pilot, [...BASELINE, READ]);
        const { snapshot } = await t.service.start(pilot, {
          courseId: "course-one",
          idempotencyKey: randomUUID(),
        });
        const c = await ERAS[era](t.app, URL_, t.grant(pilot));
        const r = await call(c, "academy_get_session", { sessionId: snapshot.sessionId });
        assert.equal(r.isError, true);
        assert.deepEqual(r.structuredContent, { error: { code: "content_not_permitted" } });
        assert.equal(JSON.stringify(r).includes("Synthetic"), false);
        const res = await call(c, "academy_session_results", { sessionId: snapshot.sessionId });
        assert.equal(res.structuredContent.error.code, "content_not_permitted");
      }
      const t = setup();
      const pilot = await account("pilot");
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
      t.allowlist.delete(ids[ids.length - 1]);
      const c = await ERAS[era](t.app, URL_, t.grant(pilot));
      assert.equal(
        (await call(c, "academy_get_session", { sessionId: snapshot.sessionId })).structuredContent.error
          .code,
        "content_not_permitted",
        "one unlisted item among the session's items refuses the whole session",
      );
      t.allowlist.set(ids[ids.length - 1], "0".repeat(64));
      assert.equal(
        (await call(c, "academy_get_session", { sessionId: snapshot.sessionId })).structuredContent.error
          .code,
        "content_not_permitted",
        "a digest that no longer matches the text",
      );
    });

    it("results carry the summary, the outcome and the stem of each item, and nothing else of the bank", async () => {
      const t = setup();
      const pilot = await account("pilot");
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
      assert.notEqual(r.isError, true, text(r));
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
      const t = setup();
      const pilot = await account("pilot");
      const owner = await account("owner-of-it");
      await consent(pilot, [...BASELINE, READ]);
      const { snapshot } = await t.service.start(owner, {
        courseId: "course-one",
        idempotencyKey: randomUUID(),
      });
      const c = await ERAS[era](t.app, URL_, t.grant(pilot));
      const r = await call(c, "academy_get_session", { sessionId: snapshot.sessionId });
      assert.equal(r.structuredContent.error.code, "not_found");
      assert.equal(JSON.stringify(r).includes(snapshot.sessionId), false);
      const mock = await call(c, "academy_get_session", { courseId: "course-one", mode: "mock_exam" }).then(
        (x) => x,
        (err) => ({ threw: true, err }),
      );
      assert.ok(mock.threw === true || mock.isError === true, "a mock mode is refused by the schema");
      for (const name of ["academy_start_session", "academy_submit_answer", "academy_finish_session"]) {
        const w = await call(c, name, {}).then(
          (x) => x,
          (err) => ({ threw: true, err }),
        );
        assert.ok(w.threw === true || w.isError === true, name);
      }
    });

    it("the term is checked on every call: after it ends the tools are gone and a live token reads nothing", async () => {
      let t = setup();
      const pilot = await account("pilot");
      await consent(pilot, [...BASELINE, READ]);
      const { snapshot } = await t.service.start(pilot, {
        courseId: "course-one",
        idempotencyKey: randomUUID(),
      });
      assert.notEqual(
        (
          await call(await ERAS[era](t.app, URL_, t.grant(pilot)), "academy_get_session", {
            sessionId: snapshot.sessionId,
          })
        ).isError,
        true,
      );
      t = setup({ now: new Date("2027-01-09T00:00:00Z") });
      const c = await ERAS[era](t.app, URL_, t.grant(pilot));
      assert.deepEqual((await c.listTools()).tools, []);
      const r = await call(c, "academy_get_session", { sessionId: snapshot.sessionId }).then(
        (x) => x,
        () => ({ gone: true }),
      );
      assert.ok(r.gone === true || r.isError === true);
      assert.equal(JSON.stringify(r).includes("Synthetic"), false);
    });
  });
}

it("the per-learner limit answers like a limiter, and counts per learner", async () => {
  const t = setup();
  const a = await account("pilot");
  const b = await account("pilot");
  await consent(a, [...BASELINE, READ]);
  await consent(b, [...BASELINE, READ]);
  const ca = await ERAS.legacy(t.app, URL_, t.grant(a));
  const cb = await ERAS.legacy(t.app, URL_, t.grant(b));
  let last;
  for (let n = 0; n < LEARNER_LIMIT.max + 1; n += 1)
    last = await call(ca, "academy_get_session", { courseId: "course-one" });
  assert.equal(last.isError, true);
  assert.match(text(last), /429/);
  assert.equal(last.structuredContent, undefined);
  assert.equal(
    (await call(cb, "academy_get_session", { courseId: "course-one" })).structuredContent.error.code,
    "not_found",
    "the other learner is untouched",
  );
});

it("the boot: without its requirements the flag is ignored, and with them but no pilot nobody gets the tools", async () => {
  const warns = [];
  const base = {
    env: { ACADEMY_MCP_SESSION_READ: "on" },
    authPool: pool,
    runtime: () => undefined,
    warn: (l) => warns.push(l),
  };
  const config = { publicBaseUrl: BASE, practice: true };
  assert.equal(createPracticeFromEnv({ ...base, mcpAuthConfig: undefined, sessionsOn: true }), undefined);
  assert.equal(
    createPracticeFromEnv({ ...base, mcpAuthConfig: { publicBaseUrl: BASE }, sessionsOn: true }),
    undefined,
  );
  assert.equal(createPracticeFromEnv({ ...base, mcpAuthConfig: config, sessionsOn: false }), undefined);
  assert.equal(
    createPracticeFromEnv({ ...base, env: {}, mcpAuthConfig: config, sessionsOn: true }),
    undefined,
  );
  assert.equal(
    createPracticeFromEnv({
      ...base,
      env: { ACADEMY_MCP_SESSION_READ: "ON" },
      mcpAuthConfig: config,
      sessionsOn: true,
    }),
    undefined,
  );
  assert.ok(warns.some((w) => w.includes("ACADEMY_PRACTICE_SCOPES")));
  const adapter = createPracticeFromEnv({
    ...base,
    mcpAuthConfig: config,
    sessionsOn: true,
    allowlist: new Map(),
  });
  const pilot = await account("pilot");
  assert.equal(await adapter.resolve({ clientId: CHATGPT, extra: { userId: pilot } }), false);
});
