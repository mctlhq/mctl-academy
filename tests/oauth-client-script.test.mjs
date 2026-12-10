import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import net from "node:net";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

// The operator script, driven as a child process against a throwaway database
// migrated through initDb(). All users and clients are synthetic.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();

const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { authPool } = await import("../server/auth.mjs");
const { waitForConnection } = await import("../server/academy/oauth-client-store.mjs");
const { app } = await import("../server/app.mjs");
const { authedUser, oauthResourceSeeded } = await import("./helpers/auth-test-helper.mjs");
const { REDIRECT, OFFLINE_SCOPE, RESOURCE, makeFlow } = await import("./helpers/mcp-oauth-flow.mjs");

// The CLI runs in its own process and refuses an empty oauthResource.
if (!db.skip) await oauthResourceSeeded();

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});

const opt = { skip: db.skip ?? false };
const flow = makeFlow({ app, authPool });
const SCRIPT = new URL("../scripts/oauth-client.mjs", import.meta.url).pathname;

/** Runs the real CLI. Resolves { code, stdout, stderr } and never rejects. */
function cli(args, env = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT, ...args],
      { env: { ...process.env, ...env } },
      (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }),
    );
  });
}
const createArgs = (id, over = {}) => [
  "create",
  "--client-id",
  id,
  "--name",
  over.name ?? "Synthetic client",
  "--redirect-uri",
  over.uri ?? REDIRECT,
  "--actor",
  "operator-1",
];
const mcpMe = (token) =>
  app.request("/mcp/me", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "cf-connecting-ip": flow.nextIp(),
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
const snapshot = async () => {
  const out = {};
  for (const t of [
    "oauthClient",
    "oauthClientResource",
    "oauthResource",
    "oauthConsent",
    "academy_oauth_pair_fence",
  ]) {
    out[t] = (await authPool.query(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0].n;
  }
  return out;
};

test("T2 a script-created client runs the full flow", opt, async () => {
  const r = await cli(createArgs("syn-loopback"));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).result, "created");
  const { rows } = await authPool.query(`SELECT * FROM "oauthClient" WHERE "clientId" = 'syn-loopback'`);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tokenEndpointAuthMethod, "none");
  assert.equal(rows[0].requirePKCE, true);
  assert.equal(rows[0].clientSecret, null);
  assert.equal(rows[0].contacts, null);
  assert.deepEqual(rows[0].scopes, ["academy:progress.read", "offline_access"]);
  const links = await authPool.query(
    `SELECT "resourceId" FROM "oauthClientResource" WHERE "clientId" = 'syn-loopback'`,
  );
  assert.deepEqual(
    links.rows.map((x) => x.resourceId),
    [RESOURCE],
  );

  const u = await authedUser({ githubLogin: "ocs-t2" });
  const t = await flow.fullFlow(u.cookie, "syn-loopback", OFFLINE_SCOPE);
  assert.ok(t.access_token && t.refresh_token);
  assert.equal((await mcpMe(t.access_token)).status, 200);
});

test("T4 create is idempotent and refuses a different spec", opt, async () => {
  const first = await cli(createArgs("syn-idem"));
  assert.equal(first.code, 0, first.stderr);
  const before = (await authPool.query(`SELECT "updatedAt" FROM "oauthClient" WHERE "clientId" = 'syn-idem'`))
    .rows[0];
  const again = await cli(createArgs("syn-idem"));
  assert.equal(again.code, 0);
  assert.equal(JSON.parse(again.stdout).result, "unchanged");
  const after1 = (await authPool.query(`SELECT "updatedAt" FROM "oauthClient" WHERE "clientId" = 'syn-idem'`))
    .rows[0];
  assert.deepEqual(after1, before);
  const other = await cli(createArgs("syn-idem", { name: "Another name" }));
  assert.equal(other.code, 2);
  assert.equal(JSON.parse(other.stdout).result, "conflict");

  const [a, b] = await Promise.all([cli(createArgs("syn-race")), cli(createArgs("syn-race"))]);
  assert.deepEqual([a.code, b.code], [0, 0], a.stderr + b.stderr);
  assert.deepEqual([JSON.parse(a.stdout).result, JSON.parse(b.stdout).result].sort(), [
    "created",
    "unchanged",
  ]);
  assert.equal(
    (await authPool.query(`SELECT 1 FROM "oauthClient" WHERE "clientId" = 'syn-race'`)).rowCount,
    1,
  );
});

test("T5 refusals and --dry-run write nothing", opt, async () => {
  const snap = await snapshot();
  const dry = await cli([...createArgs("syn-dry"), "--dry-run"]);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).result, "dry_run");
  for (const bad of [
    createArgs("syn-bad", { uri: "http://example.com:8080/cb" }),
    createArgs("Bad_Id"),
    ["create", "--client-id", "syn-noactor", "--name", "x", "--redirect-uri", REDIRECT],
  ]) {
    assert.equal((await cli(bad)).code, 1);
  }
  // An id with leftover fence rows but no client is never reused.
  const u = await authedUser({ githubLogin: "ocs-t5" });
  await authPool.query(
    `INSERT INTO academy_oauth_pair_fence ("userId", "clientId") VALUES ($1, 'syn-ghost')`,
    [u.userId],
  );
  const snap2 = await snapshot();
  const ghost = await cli(createArgs("syn-ghost"));
  assert.equal(ghost.code, 2);
  assert.equal(JSON.parse(ghost.stdout).result, "refused_reused_id");
  assert.deepEqual(await snapshot(), snap2);
  assert.equal(snap2.oauthClient, snap.oauthClient);
  // A disabled id is never re-enabled.
  assert.equal(
    (await cli(["disable", "--client-id", "syn-idem", "--actor", "operator-1", "--reason", "test"])).code,
    0,
  );
  const re = await cli(createArgs("syn-idem"));
  assert.equal(re.code, 2);
  assert.equal(JSON.parse(re.stdout).result, "refused_disabled");
});

test("T6b disable counts codes without parsing unrelated verification rows", opt, async () => {
  // Sign-in state and e-mail tokens share the table and are not JSON. The count
  // must never cast one of them. This is a smoke test only: today's planner runs
  // starts_with first anyway, so it cannot fail on the old operand order; the
  // guarantee comes from the CASE in COUNTS_SQL, not from this test.
  for (const value of ["not json at all", "plain-token-value"]) {
    await authPool.query(
      `insert into verification (id, identifier, value, "expiresAt") values (gen_random_uuid()::text, $1, $2, now() + interval '1 hour')`,
      [`signin-${value.length}`, value],
    );
  }
  assert.equal((await cli(createArgs("syn-nonjson"))).code, 0);
  const r = await cli([
    "disable",
    "--client-id",
    "syn-nonjson",
    "--actor",
    "operator-1",
    "--reason",
    "synthetic",
  ]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).result, "disabled");
});

test("T6 disable cuts off every learner and leaves other clients alone", opt, async () => {
  assert.equal((await cli(createArgs("syn-victim"))).code, 0);
  assert.equal((await cli(createArgs("syn-other"))).code, 0);
  const a = await authedUser({ githubLogin: "ocs-t6a" });
  const b = await authedUser({ githubLogin: "ocs-t6b" });
  const ta = await flow.fullFlow(a.cookie, "syn-victim", OFFLINE_SCOPE);
  const tb = await flow.fullFlow(b.cookie, "syn-victim");
  const keep = await flow.fullFlow(a.cookie, "syn-other");
  assert.equal((await mcpMe(ta.access_token)).status, 200);

  const r = await cli([
    "disable",
    "--client-id",
    "syn-victim",
    "--actor",
    "operator-1",
    "--reason",
    "synthetic retirement",
  ]);
  assert.equal(r.code, 0, r.stderr);
  const receipt = JSON.parse(r.stdout);
  assert.equal(receipt.result, "disabled");
  assert.ok(Date.parse(receipt.rerun_after) > Date.parse(receipt.at));
  assert.deepEqual(Object.values(receipt.counts), [0, 0, 0, 0, 0]);

  for (const t of [ta, tb]) {
    const res = await mcpMe(t.access_token);
    assert.equal(res.status, 401);
    assert.ok(res.headers.get("www-authenticate"));
  }
  const refresh = await flow.token({
    grant_type: "refresh_token",
    refresh_token: ta.refresh_token,
    client_id: "syn-victim",
    resource: RESOURCE,
  });
  assert.notEqual(refresh.status, 200);
  const next = await flow.authorize(a.cookie, "syn-victim", {
    code_challenge: "x".repeat(43),
    code_challenge_method: "S256",
  });
  assert.equal(next.params.get("code"), null);
  assert.equal((await mcpMe(keep.access_token)).status, 200);

  const again = await cli([
    "disable",
    "--client-id",
    "syn-victim",
    "--actor",
    "operator-1",
    "--reason",
    "re-run",
  ]);
  assert.equal(again.code, 0);
  const row = (await authPool.query(`SELECT metadata FROM "oauthClient" WHERE "clientId" = 'syn-victim'`))
    .rows[0];
  assert.equal(row.metadata.academy.disableReason, "synthetic retirement");
  assert.equal(
    (await cli(["disable", "--client-id", "syn-nope", "--actor", "operator-1", "--reason", "x"])).code,
    2,
  );
  assert.equal(
    (await authPool.query(`SELECT 1 FROM "oauthClient" WHERE "clientId" = 'syn-victim'`)).rowCount,
    1,
  );
});

test("T9 list and public client endpoints expose no audit or learner data", opt, async () => {
  const r = await cli(["list"]);
  assert.equal(r.code, 0, r.stderr);
  const { clients } = JSON.parse(r.stdout);
  assert.ok(clients.some((c) => c.clientId === "syn-loopback"));
  for (const c of clients) {
    assert.deepEqual(
      Object.keys(c).sort(),
      [
        "clientId",
        "consentingLearners",
        "createdAt",
        "createdBy",
        "disabledAt",
        "disabledBy",
        "disabled",
        "liveAccess",
        "liveRefresh",
        "name",
        "redirectUris",
        "scopes",
        "updatedAt",
        "uri",
      ].sort(),
    );
  }
  const u = await authedUser({ githubLogin: "ocs-t9" });
  const q = new URLSearchParams({ client_id: "syn-loopback" });
  const res = await app.request(`/api/auth/oauth2/public-client?${q}`, { headers: { Cookie: u.cookie } });
  const text = await res.text();
  for (const leak of ["specDigest", "createdBy", "disableReason", "operator-1"]) {
    assert.ok(!text.includes(leak), `${leak} leaked`);
  }
});

test("T10 and T11 secrets stay out of output; options and preflight are strict", opt, async () => {
  const password = new URL(db.url).password;
  const runs = [
    await cli(["list"]),
    await cli(createArgs("syn-hyg")),
    await cli(["disable", "--client-id", "syn-hyg", "--actor", "operator-1", "--reason", "x"]),
    await cli(["list"], { DATABASE_URL: db.url.replace(/\/[^/]*$/, "/no_such_db_xyz") }),
  ];
  assert.equal(runs[3].code, 4);
  const stderr = JSON.parse(runs[3].stderr.trim());
  assert.deepEqual(Object.keys(stderr).sort(), ["code", "constraint", "error"]);
  for (const r of runs) {
    const text = r.stdout + r.stderr;
    assert.ok(!text.includes(db.url), "DATABASE_URL leaked");
    if (password) assert.ok(!text.includes(password), "password leaked");
    assert.ok(!/ocs-t\d|@example/i.test(text), "learner data leaked");
  }
  for (const flag of ["--database-url", "--secret", "--contact"]) {
    assert.equal((await cli(["list", flag, "x"])).code, 1, flag);
  }
  assert.equal((await cli(["list"], { DATABASE_URL: "" })).code, 4);
});

test(
  "T11b an option of another command is refused before any connection; disable has no preview",
  opt,
  async () => {
    assert.equal((await cli(createArgs("syn-opt"))).code, 0);
    const disableArgs = ["disable", "--client-id", "syn-opt", "--actor", "operator-1", "--reason", "x"];
    // No database at all: the refusal must come from the parser, not from a connection.
    const noDb = { DATABASE_URL: "" };
    for (const extra of [["--dry-run"], ["--name", "n"], ["--uri", "https://example.org/"]]) {
      const r = await cli([...disableArgs, ...extra], noDb);
      assert.equal(r.code, 1, `disable ${extra[0]}`);
      assert.match(JSON.parse(r.stderr.trim()).detail, /^option --[a-z-]+ is not valid for disable$/);
    }
    assert.equal((await cli(["list", "--client-id", "syn-opt"], noDb)).code, 1);
    assert.equal((await cli(["list", "--reason", "x"], noDb)).code, 1);
    assert.equal((await cli([...createArgs("syn-opt2"), "--reason", "x"], noDb)).code, 1);
    // The client the refused disable named is still enabled and untouched.
    const row = (await authPool.query(`select disabled from "oauthClient" where "clientId" = 'syn-opt'`))
      .rows[0];
    assert.notEqual(row.disabled, true); // NULL or false: still enabled
    // The accepted forms still work.
    assert.equal((await cli(disableArgs)).code, 0);
  },
);

test("T12 no server file imports the store; the script imports no auth or app", () => {
  const walk = (dir) =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
    );
  const serverDir = new URL("../server", import.meta.url).pathname;
  for (const f of walk(serverDir).filter((p) => p.endsWith(".mjs"))) {
    if (f.endsWith("oauth-client-store.mjs")) continue;
    assert.ok(!readFileSync(f, "utf8").includes("oauth-client-store"), `${f} imports the store`);
  }
  const script = readFileSync(SCRIPT, "utf8");
  assert.ok(!/server\/(auth|app)\.mjs/.test(script.replace(/^\/\/.*$/gm, "")));
});

/** A port nothing listens on yet. */
async function freePort() {
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", () => r(null)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (probe.address());
  await new Promise((r) => probe.close(r));
  return port;
}

test("a connection refused at start is retried until the database admits it", opt, async () => {
  const target = new URL(/** @type {string} */ (db.url));
  const port = await freePort();
  const sockets = new Set();
  const proxy = net.createServer((client) => {
    const upstream = net.connect(Number(target.port || 5432), target.hostname);
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on("error", () => {});
    }
    client.pipe(upstream).pipe(client);
  });
  const url = new URL(target);
  url.hostname = "127.0.0.1";
  url.port = String(port);
  const timer = setTimeout(() => proxy.listen(port, "127.0.0.1"), 3000);
  try {
    const r = await cli(["list"], { DATABASE_URL: url.href });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).action, "list");
  } finally {
    clearTimeout(timer);
    for (const s of sockets) s.destroy();
    proxy.close();
  }
});

test("waitForConnection retries only a refusal, and gives up", async () => {
  const fail = (code) => Object.assign(new Error(code), { code });
  const pool = (errors) => {
    const calls = { n: 0 };
    return {
      calls,
      query: async () => {
        const code = errors[calls.n++];
        if (code) throw fail(code);
      },
    };
  };
  const opts = { attempts: 3, delayMs: 1 };
  const late = pool(["ECONNREFUSED", "ECONNREFUSED"]);
  await waitForConnection(late, opts);
  assert.equal(late.calls.n, 3);
  const never = pool(["ECONNREFUSED", "ECONNREFUSED", "ECONNREFUSED"]);
  await assert.rejects(waitForConnection(never, opts), { code: "ECONNREFUSED" });
  assert.equal(never.calls.n, 3);
  const other = pool(["28P01"]);
  await assert.rejects(waitForConnection(other, opts), { code: "28P01" });
  assert.equal(other.calls.n, 1);
});

test("disable accepts an issued dynamic client id and refuses a malformed one", opt, async () => {
  const dcrId = `dcr_${"d".repeat(32)}`;
  await authPool.query(
    `insert into "oauthResource" (id, identifier, name, "createdAt") values ('r-dcr', $1, 'Academy', now())
     on conflict (identifier) do nothing`,
    [RESOURCE],
  );
  await flow.createClient(dcrId);
  const r = await cli(["disable", "--client-id", dcrId, "--actor", "operator-1", "--reason", "dcr abuse"]);
  assert.equal(r.code, 0, r.stderr);
  const row = (await authPool.query(`SELECT disabled FROM "oauthClient" WHERE "clientId" = $1`, [dcrId]))
    .rows[0];
  assert.equal(row.disabled, true);
  assert.equal(
    (await cli(["disable", "--client-id", "dcr_short", "--actor", "operator-1", "--reason", "x"])).code,
    1,
  );
});
