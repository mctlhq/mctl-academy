import { FENCE_SQL } from "./helpers/oauth-fence-stamp.mjs";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { betterAuth } from "better-auth";
import { oauthProvider, getOAuthProviderApi } from "@better-auth/oauth-provider";
import { oauthFencePlugin } from "../server/academy/oauth-fence.mjs";
import { createThrowawayDb, migrateMain, OAUTH_TABLES } from "./helpers/oauth-db.mjs";

/**
 * The OAuth provider migration (migrations/1755200000000_...), applied through
 * the normal chain on throwaway databases.
 */

const provider = oauthProvider({ disableJwtPlugin: true, loginPage: "/login", consentPage: "/consent" });

// FK ON DELETE actions as pg_constraint.confdeltype: c = CASCADE, n = SET NULL.
// Deliberate: the model declares none for userId/clientId/refreshId; the
// migration states CASCADE (PRIVACY.md deletion relies on it).
const EXPECTED_FK = {
  "oauthClient.userId": ["user", "id", "c"],
  "oauthClientResource.clientId": ["oauthClient", "clientId", "c"],
  "oauthClientResource.resourceId": ["oauthResource", "identifier", "c"],
  "oauthRefreshToken.clientId": ["oauthClient", "clientId", "c"],
  "oauthRefreshToken.sessionId": ["session", "id", "n"],
  "oauthRefreshToken.userId": ["user", "id", "c"],
  "oauthAccessToken.clientId": ["oauthClient", "clientId", "c"],
  // CASCADE since 1755300000000 (G1b-B4): a deleted session deletes its access rows.
  "oauthAccessToken.sessionId": ["session", "id", "c"],
  "oauthAccessToken.userId": ["user", "id", "c"],
  "oauthAccessToken.refreshId": ["oauthRefreshToken", "id", "c"],
  "oauthConsent.clientId": ["oauthClient", "clientId", "c"],
  "oauthConsent.userId": ["user", "id", "c"],
  // The grant ledger of 1755300000000: both cascades fire its AFTER DELETE trigger.
  "academy_oauth_grant.clientId": ["oauthClient", "clientId", "c"],
  "academy_oauth_grant.userId": ["user", "id", "c"],
};

const PG_TYPE = {
  string: "text",
  boolean: "boolean",
  number: "integer",
  date: "timestamp with time zone",
  json: "jsonb",
  "string[]": "jsonb",
};

const LEDGER_INDEXES = {
  oauthAccessToken: ["oauthAccessToken_expiresAt_idx"],
  oauthRefreshToken: ["oauthRefreshToken_expiresAt_idx"],
  // The idle dynamic-client sweep (1756100000000).
  oauthClient: ["oauthClient_dcr_created_idx"],
};

/** Maps the installed model to the shape the 1.7.29 generator produces. */
function expectedFromModel() {
  const out = {};
  for (const [key, model] of Object.entries(/** @type {Record<string, any>} */ (provider.schema))) {
    const table = model.modelName ?? key;
    const columns = { id: { type: "text", nullable: false } };
    const uniques = [];
    const indexes = [];
    const fence = /** @type {Record<string, any>} */ (oauthFencePlugin(() => undefined).schema)[key];
    for (const [name, f] of Object.entries({ ...model.fields, ...fence?.fields })) {
      columns[name] = { type: PG_TYPE[f.type], nullable: f.required === false };
      if (f.unique) uniques.push(name);
      if (f.index) indexes.push(`${table}_${name}_idx`);
    }
    for (const idx of model.indexes ?? []) {
      indexes.push(`${table}_${idx.fields.join("_")}_${idx.unique ? "uidx" : "idx"}`);
    }
    // Indexes the ledger lifecycle migration (#669, 1755600000000) adds on top of the
    // generated schema, for the bounded expiry sweep.
    indexes.push(...(LEDGER_INDEXES[table] ?? []));
    out[table] = { columns, uniques: uniques.sort(), indexes: indexes.sort() };
  }
  return out;
}

async function oauthTables(c) {
  const { rows } = await c.query(
    `select table_name from information_schema.tables where table_schema = 'public' and table_name like 'oauth%' order by 1`,
  );
  return rows.map((r) => r.table_name);
}

async function columnSnapshot(c) {
  const { rows } = await c.query(
    `select table_name, column_name, data_type, is_nullable from information_schema.columns
     where table_schema = 'public' and table_name not like 'oauth%' and table_name not in ('academy_oauth_grant', 'academy_oauth_pair_fence')
       and table_name not like 'academy_session%'
     order by 1, 2`,
  );
  return rows;
}

const count = async (c, sql, params) => Number((await c.query(sql, params)).rows[0].n);
const now = () => new Date();

describe("OAuth provider migration", async () => {
  const db = await createThrowawayDb();
  const opts = { skip: db.skip ?? false };
  /** @type {pg.Client} */
  let c;

  before(async () => {
    if (db.skip) return;
    await migrateMain(db.url, "up");
    c = new pg.Client({ connectionString: db.url });
    await c.connect();
  });
  after(async () => {
    await c?.end();
    await db.drop();
  });

  test("T1 up/down/up creates seven tables, then none, then seven", opts, async () => {
    const MIGRATION = "1755200000000_oauth-provider-schema";
    const REVOCATION = "1755300000000_oauth-revocation";
    const names = async () =>
      (await c.query(`select name from pgmigrations order by name`)).rows.map((r) => r.name);
    assert.deepEqual(await oauthTables(c), [...OAUTH_TABLES].sort());
    assert.ok((await names()).includes(MIGRATION));
    assert.ok((await names()).includes(REVOCATION));
    const withMigration = await names();

    // The DCR class migration is the newest, then the mock-exam migration and the practice-session tables (no OAuth table), then the CIMD constraint
    // migrations, then the ledger lifecycle one (#669), then the attempts index migration (#667,
    // no OAuth table); they go first. The revocation
    // migration sits on top of the provider schema: one down each, in reverse order.
    await migrateMain(db.url, "down");
    assert.deepEqual(await oauthTables(c), [...OAUTH_TABLES].sort());
    await migrateMain(db.url, "down");
    assert.deepEqual(await oauthTables(c), [...OAUTH_TABLES].sort());
    await migrateMain(db.url, "down");
    assert.deepEqual(await oauthTables(c), [...OAUTH_TABLES].sort());
    await migrateMain(db.url, "down");
    assert.deepEqual(await oauthTables(c), [...OAUTH_TABLES].sort());
    await migrateMain(db.url, "down");
    assert.deepEqual(await oauthTables(c), [...OAUTH_TABLES].sort());
    await migrateMain(db.url, "down");
    assert.deepEqual(await oauthTables(c), [...OAUTH_TABLES].sort());
    await migrateMain(db.url, "down");
    assert.deepEqual(await oauthTables(c), [...OAUTH_TABLES].sort());
    await migrateMain(db.url, "down");
    assert.deepEqual(await oauthTables(c), [...OAUTH_TABLES].sort());
    await migrateMain(db.url, "down");
    assert.deepEqual(await oauthTables(c), [...OAUTH_TABLES].sort());
    await migrateMain(db.url, "down");
    assert.deepEqual(await oauthTables(c), []);
    assert.deepEqual(
      await names(),
      withMigration.filter(
        (n) =>
          n !== MIGRATION &&
          n !== REVOCATION &&
          !n.endsWith("oauth-request-fence") &&
          !n.endsWith("oauth-ledger-lifecycle") &&
          !n.endsWith("attempts-user-question-latest-index") &&
          !n.endsWith("practice-sessions") &&
          !n.endsWith("mock-exam-sessions") &&
          !n.endsWith("oauth-cimd-contacts") &&
          !n.endsWith("oauth-cimd-client-assertion") &&
          !n.endsWith("oauth-dcr-class"),
      ),
    );
    const afterDown = await columnSnapshot(c);

    await migrateMain(db.url, "up");
    assert.deepEqual(await oauthTables(c), [...OAUTH_TABLES].sort());
    assert.deepEqual(await names(), withMigration);
    assert.deepEqual(await columnSnapshot(c), afterDown);
    assert.equal(
      await count(
        c,
        `select count(*) n from information_schema.tables where table_name = 'pgmigrations_oauth_staged'`,
      ),
      0,
    );
  });

  test("T2b CHECK constraints exist and refuse non-public clients (T11)", opts, async () => {
    const { rows } = await c.query(
      `select conname from pg_constraint where conrelid = '"oauthClient"'::regclass and contype = 'c' order by 1`,
    );
    for (const n of ["oauthClient_contacts_absent", "oauthClient_no_secret", "oauthClient_public_only"]) {
      assert.ok(
        rows.some((r) => r.conname === n),
        n,
      );
    }
    const insert = (over) => {
      const row = { id: "x", clientId: "x", redirectUris: "[]", tokenEndpointAuthMethod: "none", ...over };
      const cols = Object.keys(row);
      return c.query(
        `insert into "oauthClient" (${cols.map((k) => `"${k}"`).join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")})`,
        Object.values(row),
      );
    };
    for (const over of [
      { contacts: '["a@example.com"]' },
      { clientSecret: "s" },
      { tokenEndpointAuthMethod: "client_secret_basic" },
      { tokenEndpointAuthMethod: null },
    ]) {
      await assert.rejects(
        insert(over),
        (e) => /** @type {{ code?: string }} */ (e).code === "23514",
        JSON.stringify(over),
      );
    }
  });

  test(
    "T2 schema matches the installed 1.7.29 model; FK actions match the explicit table",
    opts,
    async () => {
      const expected = expectedFromModel();
      assert.deepEqual(Object.keys(expected).sort(), [...OAUTH_TABLES].sort());

      for (const [table, exp] of Object.entries(expected)) {
        const { rows } = await c.query(
          `select column_name, data_type, is_nullable from information_schema.columns
         where table_schema = 'public' and table_name = $1`,
          [table],
        );
        const actual = Object.fromEntries(
          rows.map((r) => [r.column_name, { type: r.data_type, nullable: r.is_nullable === "YES" }]),
        );
        assert.deepEqual(actual, exp.columns, `${table} columns`);

        const uq = await c.query(
          `select a.attname from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
         where k.conrelid = $1::regclass and k.contype = 'u' and array_length(k.conkey, 1) = 1`,
          [`"${table}"`],
        );
        assert.deepEqual(uq.rows.map((r) => r.attname).sort(), exp.uniques, `${table} uniques`);

        const ix = await c.query(
          `select indexname from pg_indexes where schemaname = 'public' and tablename = $1 and indexname !~ '(_pkey|_key)$'`,
          [table],
        );
        assert.deepEqual(ix.rows.map((r) => r.indexname).sort(), exp.indexes, `${table} indexes`);
      }

      const cu = await c.query(
        `select i.indexname, x.indisunique from pg_indexes i join pg_class k on k.relname = i.indexname
       join pg_index x on x.indexrelid = k.oid where i.indexname = 'oauthClientResource_clientId_resourceId_uidx'`,
      );
      assert.equal(cu.rows.length, 1);
      assert.equal(cu.rows[0].indisunique, true);

      const fk = await c.query(
        `select k.conrelid::regclass::text as tbl, a.attname as col, k.confrelid::regclass::text as ref,
              fa.attname as refcol, k.confdeltype
       from pg_constraint k
       join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
       join pg_attribute fa on fa.attrelid = k.confrelid and fa.attnum = k.confkey[1]
       where k.contype = 'f' and k.conrelid::regclass::text like '%oauth%'`,
      );
      const actualFk = Object.fromEntries(
        fk.rows.map((r) => [
          `${r.tbl.replaceAll('"', "")}.${r.col}`,
          [r.ref.replaceAll('"', ""), r.refcol, r.confdeltype],
        ]),
      );
      assert.deepEqual(actualFk, EXPECTED_FK);
    },
  );

  test("T3 adapter round trip writes and reads every table unchanged", opts, async () => {
    const pool = new pg.Pool({ connectionString: db.url });
    try {
      const auth = betterAuth({
        database: pool,
        secret: "x".repeat(40),
        baseURL: "http://localhost:3000",
        plugins: [provider, oauthFencePlugin(() => "t3/1:1:")],
      });
      const { adapter } = await auth.$context;
      await c.query(
        `insert into "user" (id, name, email, "emailVerified") values ('rt-u', 'rt', 'rt@example.test', true)`,
      );

      await adapter.create({
        model: "oauthClient",
        data: {
          clientId: "rt-client",
          tokenEndpointAuthMethod: "none",
          redirectUris: ["https://a.test/cb", "https://b.test/cb"],
          scopes: ["x", "y"],
          userId: "rt-u",
          createdAt: now(),
          metadata: { k: [1, 2] },
        },
      });
      await adapter.create({
        model: "oauthResource",
        data: { identifier: "https://a.test/mcp", name: "r", allowedScopes: ["x"], policyVersion: 1 },
      });
      await adapter.create({
        model: "oauthClientResource",
        data: { clientId: "rt-client", resourceId: "https://a.test/mcp", createdAt: now() },
      });
      // The grant fence (1755300000000) needs a consent and a grant row first.
      await adapter.create({
        model: "oauthConsent",
        data: {
          clientId: "rt-client",
          userId: "rt-u",
          scopes: ["x", "y"],
          createdAt: now(),
          updatedAt: now(),
        },
      });
      await c.query(
        `insert into academy_oauth_grant (code_id, "userId", "clientId") values ('rt-code', 'rt-u', 'rt-client')`,
      );
      const rt = await adapter.create({
        model: "oauthRefreshToken",
        data: {
          token: "rt-hash",
          clientId: "rt-client",
          userId: "rt-u",
          authorizationCodeId: "rt-code",
          scopes: ["x", "y"],
          resources: ["https://a.test/mcp"],
          expiresAt: now(),
          createdAt: now(),
        },
      });
      await adapter.create({
        model: "oauthAccessToken",
        data: {
          token: "at-hash",
          clientId: "rt-client",
          userId: "rt-u",
          authorizationCodeId: "rt-code",
          refreshId: rt.id,
          scopes: ["x"],
          expiresAt: now(),
          createdAt: now(),
        },
      });
      await adapter.create({ model: "oauthClientAssertion", data: { expiresAt: now() } });

      for (const t of OAUTH_TABLES) assert.equal(await count(c, `select count(*) n from "${t}"`), 1, t);

      const client = await adapter.findOne({
        model: "oauthClient",
        where: [{ field: "clientId", value: "rt-client" }],
      });
      assert.deepEqual(client.redirectUris, ["https://a.test/cb", "https://b.test/cb"]);
      assert.deepEqual(client.scopes, ["x", "y"]);
      const raw = await c.query(
        `select "redirectUris", "metadata" from "oauthClient" where "clientId" = 'rt-client'`,
      );
      assert.deepEqual(raw.rows[0].redirectUris, ["https://a.test/cb", "https://b.test/cb"]);
      assert.deepEqual(raw.rows[0].metadata, { k: [1, 2] });
      const refresh = await adapter.findOne({
        model: "oauthRefreshToken",
        where: [{ field: "token", value: "rt-hash" }],
      });
      assert.deepEqual(refresh.scopes, ["x", "y"]);
      assert.deepEqual(refresh.resources, ["https://a.test/mcp"]);
    } finally {
      await pool.end();
      await c.query(`delete from "user" where id = 'rt-u'`);
      await c.query(`delete from "oauthResource"`);
      await c.query(`delete from "oauthClientAssertion"`);
    }
  });

  /** One user with a client, consent, refresh token and access token. */
  async function seedUser(tag) {
    const u = `u-${tag}`;
    const s = `s-${tag}`;
    const cl = `client-${tag}`;
    await c.query(`insert into "user" (id, name, email, "emailVerified") values ($1, $1, $2, true)`, [
      u,
      `${tag}@example.test`,
    ]);
    await c.query(
      `insert into "session" (id, "expiresAt", token, "updatedAt", "userId") values ($1, now() + interval '1 day', $2, now(), $3)`,
      [s, `st-${tag}`, u],
    );
    await c.query(
      `insert into "oauthClient" (id, "clientId", "redirectUris", "userId", "tokenEndpointAuthMethod") values ($1, $1, '["https://a.test/cb"]', $2, 'none')`,
      [cl, u],
    );
    await c.query(
      `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt", "academyFence") values ($1, $2, $3, '[]', now(), now(), ${FENCE_SQL})`,
      [`consent-${tag}`, cl, u],
    );
    // The grant fence needs a grant row and authorizationCodeId on token rows.
    await c.query(`insert into academy_oauth_grant (code_id, "userId", "clientId") values ($1, $2, $3)`, [
      `code-${tag}`,
      u,
      cl,
    ]);
    await c.query(
      `insert into "oauthRefreshToken" (id, token, "clientId", "sessionId", "userId", "authorizationCodeId", scopes, "expiresAt", "createdAt") values ($1, $2, $3, $4, $5, $6, '[]', now(), now())`,
      [`rt-${tag}`, `rth-${tag}`, cl, s, u, `code-${tag}`],
    );
    await c.query(
      `insert into "oauthAccessToken" (id, token, "clientId", "sessionId", "userId", "authorizationCodeId", "refreshId", scopes, "expiresAt", "createdAt") values ($1, $2, $3, $4, $5, $6, $7, '[]', now(), now())`,
      [`at-${tag}`, `ath-${tag}`, cl, s, u, `code-${tag}`, `rt-${tag}`],
    );
    return { u, s, cl };
  }
  const rowsFor = async (tag) => {
    const out = {};
    for (const t of ["oauthClient", "oauthConsent", "oauthRefreshToken", "oauthAccessToken"]) {
      out[t] = await c.query(`select * from "${t}" where id like $1 order by id`, [`%${tag}`]);
      out[t] = out[t].rows;
    }
    return out;
  };

  test("T4 deleting a user removes exactly that user's OAuth rows", opts, async () => {
    await seedUser("a");
    await seedUser("b");
    const bBefore = await rowsFor("b");
    await c.query(`delete from "user" where id = 'u-a'`);
    const a = await rowsFor("a");
    for (const [t, rows] of Object.entries(a)) assert.equal(rows.length, 0, t);
    assert.deepEqual(await rowsFor("b"), bBefore);
    for (const t of ["oauthClient", "oauthConsent", "oauthRefreshToken", "oauthAccessToken"]) {
      assert.equal(await count(c, `select count(*) n from "${t}"`), 1, t);
    }
  });

  test(
    "T5 deleting a session deletes its access row and keeps the refresh row with sessionId NULL",
    opts,
    async () => {
      // User b from T4 still exists (tests run in order); reseed if run alone.
      if ((await count(c, `select count(*) n from "user" where id = 'u-b'`)) === 0) await seedUser("b");
      await c.query(`delete from "session" where id = 's-b'`);
      // G1b-B4: access rows are ON DELETE CASCADE; offline_access refresh rows
      // survive a sign-out (owner decision 2026-11-29) with sessionId NULL.
      const refresh = await c.query(`select "sessionId" from "oauthRefreshToken" where id like '%b'`);
      assert.equal(refresh.rows.length, 1);
      assert.equal(refresh.rows[0].sessionId, null);
      assert.equal(await count(c, `select count(*) n from "oauthAccessToken" where id like '%b'`), 0);
    },
  );

  test("T6 token storage is the plugin's hash, not the bearer value", opts, async () => {
    // Needs client-b, which T4 seeds; reseed if run alone, as T5 does.
    if ((await count(c, `select count(*) n from "user" where id = 'u-b'`)) === 0) await seedUser("b");
    const hashed = getOAuthProviderApi(/** @type {any} */ ({}), {
      storeTokens: "hashed",
      loginPage: "/login",
      consentPage: "/consent",
    });
    const dflt = getOAuthProviderApi(/** @type {any} */ ({}), {
      loginPage: "/login",
      consentPage: "/consent",
    });
    const raw = "raw-bearer-token-value";
    for (const type of ["access_token", "refresh_token"]) {
      const h = await hashed.hashToken(raw, type);
      assert.equal(h, await dflt.hashToken(raw, type));
      assert.notEqual(h, raw);
      assert.match(h, /^[A-Za-z0-9_-]{43}$/);
    }
    const h = await dflt.hashToken(raw, "access_token");
    await c.query(
      `insert into "oauthAccessToken" (id, token, "clientId", scopes, "expiresAt", "createdAt") values ('at-hash', $1, 'client-b', '[]', now(), now())`,
      [h],
    );
    assert.equal(await count(c, `select count(*) n from "oauthAccessToken" where token = $1`, [h]), 1);
    assert.equal(await count(c, `select count(*) n from "oauthAccessToken" where token = $1`, [raw]), 0);
  });
});
