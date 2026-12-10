import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import { withPoolClient } from "../server/academy/pool-client.mjs";
import { revokePair } from "../server/academy/oauth-revoke.mjs";
import { createClient } from "../server/academy/oauth-client-store.mjs";
import { validateCreateSpec } from "../server/academy/oauth-client-policy.mjs";
import { runLedgerSweep } from "../server/academy/oauth-ledger-sweep.mjs";

// A pooled client held across statements needs an 'error' listener (issue #707, proposal A4, slice 1f
// follow-up). pg-pool removes its own listener when it lends a client, and pg emits 'error' on a client whose
// backend ends while no query is in flight (a database restart, pg_terminate_backend, an idle-in-transaction
// timeout): with no listener that is an uncaught exception and the pod dies instead of failing one request.
//
//   - the helper `withPoolClient`, against a fake pool and client;
//   - the three production users of it, against a real database: the learner's revocation of a pair
//     (`revokePair`), the operator's client creation (`createClient`) and the ledger sweep that every pod runs
//     on a timer (`runLedgerSweep`). The backend of the lent connection is ended just before each statement in
//     turn (`killingPool`), and each time the call must reject (the sweep: end as it does today), commit
//     nothing, destroy the connection, raise no uncaught exception, and leave the pool usable.
// Synthetic rows only.

// -- the helper ------------------------------------------------------------------------------------
class FakeClient extends EventEmitter {
  constructor() {
    super();
    /** @type {unknown[]} */
    this.released = [];
    /** The number of 'error' listeners at the moment of each release. */
    this.listenersAtRelease = /** @type {number[]} */ ([]);
    /** What pg-pool does on release: puts its own idle listener back. */
    this.poolListener = () => {};
  }
  release(/** @type {unknown} */ err) {
    this.listenersAtRelease.push(this.listenerCount("error"));
    this.released.push(err);
    this.on("error", this.poolListener);
  }
}
const lend = (/** @type {any} */ client) => ({ connect: async () => client });

describe("withPoolClient", () => {
  test("returns the result of fn and releases the client without an error", async () => {
    const client = new FakeClient();
    const out = await withPoolClient(lend(client), async (c) => {
      assert.equal(c, client);
      return "result";
    });
    assert.equal(out, "result");
    assert.deepEqual(client.released, [undefined]);
  });

  test("the listener is attached while fn runs", async () => {
    const client = new FakeClient();
    await withPoolClient(lend(client), async (c) => {
      assert.equal(c.listenerCount("error"), 1);
    });
  });

  test("the listener is removed BEFORE the release, so that the pool's own listener is the only one after", async () => {
    const client = new FakeClient();
    await withPoolClient(lend(client), async () => {});
    assert.deepEqual(client.listenersAtRelease, [0], "no listener of the helper is left at release time");
    assert.equal(client.listenerCount("error"), 1, "only the pool's own listener is left after the release");
    // The same on a failure.
    const failing = new FakeClient();
    await assert.rejects(
      withPoolClient(lend(failing), async () => {
        throw new Error("boom");
      }),
    );
    assert.deepEqual(failing.listenersAtRelease, [0]);
  });

  test("an 'error' event during fn does not throw, and the release gets that error", async () => {
    const client = new FakeClient();
    const lost = new Error("terminating connection due to administrator command");
    const out = await withPoolClient(lend(client), async (c) => {
      c.emit("error", lost);
      return "still-ok";
    });
    assert.equal(out, "still-ok");
    assert.deepEqual(client.released, [lost], "the client that saw an error is destroyed, not reused");
  });

  test("a second client error does not replace the first", async () => {
    const client = new FakeClient();
    const first = new Error("first");
    const second = new Error("second");
    await withPoolClient(lend(client), async (c) => {
      c.emit("error", first);
      c.emit("error", second);
    });
    assert.deepEqual(client.released, [first]);
  });

  test("an error that fn throws is rethrown unchanged and is what the release gets", async () => {
    const client = new FakeClient();
    const thrown = new Error("the statement failed");
    await assert.rejects(
      withPoolClient(lend(client), async () => {
        throw thrown;
      }),
      (err) => err === thrown,
    );
    assert.deepEqual(client.released, [thrown]);
  });

  test("an exception of fn outranks an earlier client error in the release", async () => {
    const client = new FakeClient();
    const lost = new Error("lost");
    const thrown = new Error("thrown");
    await assert.rejects(
      withPoolClient(lend(client), async (c) => {
        c.emit("error", lost);
        throw thrown;
      }),
      (err) => err === thrown,
    );
    assert.deepEqual(client.released, [thrown]);
  });

  test("a client that is not an emitter is used as it is: no listener call, normal release", async () => {
    /** @type {unknown[]} */
    const released = [];
    const plain = {
      query: async () => ({ rows: [] }),
      release: (/** @type {unknown} */ e) => released.push(e),
    };
    assert.equal(typeof (/** @type {any} */ (plain).on), "undefined");
    assert.equal(await withPoolClient(lend(plain), async (c) => (await c.query("x")).rows.length), 0);
    assert.deepEqual(released, [undefined]);
    const boom = new Error("boom");
    await assert.rejects(
      withPoolClient(lend(plain), async () => {
        throw boom;
      }),
      (err) => err === boom,
    );
    assert.deepEqual(released, [undefined, boom]);
  });

  test("a pool that cannot lend a client rejects and releases nothing", async () => {
    const down = new Error("no connection");
    let called = false;
    await assert.rejects(
      withPoolClient(
        {
          connect: async () => {
            throw down;
          },
        },
        async () => {
          called = true;
        },
      ),
      (err) => err === down,
    );
    assert.equal(called, false);
  });
});

// -- the production users, against a real database -----------------------------------------------------
const db = await createThrowawayDb();
const SKIP = db.skip ?? false;
const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = (/** @type {Promise<any>} */ p) =>
  p.then(
    (value) => ({ value, error: undefined }),
    (error) => ({ value: undefined, error: error ?? new Error("rejected with nothing") }),
  );
const it = (/** @type {string} */ name, /** @type {() => Promise<void>} */ fn) =>
  test(name, { skip: SKIP, timeout: 180_000 }, fn);

/** @type {pg.Client} */
let admin;
/** @type {pg.Pool} */
let victims;
const RESOURCE = "http://localhost:8080/mcp/me";

before(async () => {
  if (SKIP) return;
  await migrateMain(db.url, "up");
  admin = new pg.Client({ connectionString: db.url, application_name: "pool-client-admin" });
  await admin.connect();
  victims = new pg.Pool({ connectionString: db.url, max: 2, application_name: "pool-client-victim" });
  // The pool's own handler of idle clients: nothing below may need it for a LENT client.
  victims.on("error", () => {});
  await admin.query(
    `insert into "oauthResource" (id, identifier, name, "createdAt", "updatedAt") values ($1, $2, 'r', now(), now())`,
    [randomUUID(), RESOURCE],
  );
});

after(async () => {
  await victims?.end().catch(() => {});
  await admin?.end().catch(() => {});
  await db.drop();
});

/**
 * A pool whose lent client is the real one, so that its 'error' events are the real ones, and whose `query`
 * ends the backend of the connection just before the nth statement of the lent client (1 is the first
 * statement the code under test sends; 0 never ends it). `release` records what it was given. `seen.log` is
 * the text of every statement in order and `seen.pid` the backend of the lent connection. `before(text)`, when
 * given, runs ahead of every statement; it may throw, and then that statement is never sent.
 */
function killingPool(
  /** @type {number} */ killBefore,
  /** @type {((text: string) => Promise<void>) | undefined} */ before = undefined,
) {
  const seen = {
    statements: 0,
    pid: 0,
    log: /** @type {string[]} */ ([]),
    destroyed: /** @type {unknown[]} */ ([]),
  };
  return {
    seen,
    connect: async () => {
      const client = /** @type {any} */ (await victims.connect());
      const pid = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      seen.pid = pid;
      const original = client.query;
      const release = client.release;
      let n = 0;
      client.query = async (/** @type {any[]} */ ...args) => {
        n += 1;
        seen.statements = n;
        const text = String(typeof args[0] === "string" ? args[0] : args[0]?.text);
        seen.log.push(text.trim());
        if (before) await before(text);
        if (n === killBefore) {
          const ended = new Promise((resolve) => client.once("end", resolve));
          await admin.query("SELECT pg_terminate_backend($1)", [pid]);
          await Promise.race([ended, sleep(3000)]);
        }
        return original.apply(client, args);
      };
      client.release = (/** @type {any} */ err) => {
        client.query = original;
        client.release = release;
        seen.destroyed.push(err);
        return release.call(client, err);
      };
      return client;
    },
  };
}

/** Runs `body` with a process-level watch for an uncaught exception, which a client without a listener causes. */
async function withUncaughtWatch(/** @type {(uncaught: unknown[]) => Promise<void>} */ body) {
  const uncaught = /** @type {unknown[]} */ ([]);
  const onUncaught = (/** @type {unknown} */ e) => uncaught.push(e);
  process.on("uncaughtException", onUncaught);
  try {
    await body(uncaught);
  } finally {
    process.off("uncaughtException", onUncaught);
  }
}

/** The state of a backend as the server reports it: `idle in transaction` is a transaction left open. */
const backendState = async (/** @type {number} */ pid) =>
  (await admin.query("SELECT state FROM pg_stat_activity WHERE pid = $1", [pid])).rows[0]?.state;

const one = async (/** @type {string} */ text, /** @type {unknown[]} */ values = []) =>
  Number((await admin.query(text, values)).rows[0].n);

/** Synthetic state: runs `fn` on the admin connection in one transaction with the guards of the pair off. */
async function synthetic(/** @type {() => Promise<void>} */ fn) {
  await admin.query("BEGIN");
  try {
    await admin.query(`ALTER TABLE "oauthConsent" DISABLE TRIGGER USER`);
    await admin.query(`ALTER TABLE "verification" DISABLE TRIGGER USER`);
    for (const t of ["oauthAccessToken", "oauthRefreshToken"]) {
      await admin.query(`ALTER TABLE "${t}" DISABLE TRIGGER USER`);
    }
    await fn();
    await admin.query(`ALTER TABLE "oauthConsent" ENABLE TRIGGER USER`);
    await admin.query(`ALTER TABLE "verification" ENABLE TRIGGER USER`);
    for (const t of ["oauthAccessToken", "oauthRefreshToken"]) {
      await admin.query(`ALTER TABLE "${t}" ENABLE TRIGGER USER`);
    }
    await admin.query("COMMIT");
  } catch (e) {
    await admin.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

async function userAndClient() {
  const s = { userId: randomUUID(), clientId: `c-${randomUUID()}` };
  await admin.query(
    `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ($1, 'n', $1 || '@x.test', true, now(), now())`,
    [s.userId],
  );
  await admin.query(
    `insert into "oauthClient" (id, "clientId", "redirectUris", "tokenEndpointAuthMethod", "requirePKCE") values ($1, $1, '[]', 'none', true)`,
    [s.clientId],
  );
  return s;
}

describe("a connection that the server ends under a lent client", () => {
  // -- revokePair ----------------------------------------------------------------------------------
  /** A pair with a consent, a grant and a refresh and an access token: everything that a revocation removes. */
  async function seedPair() {
    const s = await userAndClient();
    await synthetic(async () => {
      await admin.query(
        `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt") values ($1, $2, $3, '[]', now(), now())`,
        [randomUUID(), s.clientId, s.userId],
      );
      await admin.query(
        `insert into academy_oauth_grant (code_id, "userId", "clientId", "createdAt") values ($1, $2, $3, now())`,
        [`code-${s.userId}`, s.userId, s.clientId],
      );
      await admin.query(
        `insert into "oauthRefreshToken" (id, token, "clientId", "userId", "authorizationCodeId", scopes, "expiresAt", "createdAt")
         values ($1, $1, $2, $3, $4, '[]', now() + interval '1 day', now())`,
        [randomUUID(), s.clientId, s.userId, `code-${s.userId}`],
      );
      await admin.query(
        `insert into "oauthAccessToken" (id, token, "clientId", "userId", "authorizationCodeId", scopes, "expiresAt", "createdAt")
         values ($1, $1, $2, $3, $4, '[]', now() + interval '1 hour', now())`,
        [randomUUID(), s.clientId, s.userId, `code-${s.userId}`],
      );
    });
    return s;
  }
  const pairState = async (/** @type {{ userId: string, clientId: string }} */ s) => {
    const q = (/** @type {string} */ table) =>
      one(`select count(*) n from ${table} where "userId" = $1 and "clientId" = $2`, [s.userId, s.clientId]);
    return {
      consent: await q('"oauthConsent"'),
      grants: await q("academy_oauth_grant"),
      refresh: await q('"oauthRefreshToken"'),
      access: await q('"oauthAccessToken"'),
      // The bump of a revocation: unchanged ones are NULL, so count the rows that carry a change.
      fenced: await one(
        `select count(*) n from academy_oauth_pair_fence where "userId" = $1 and "clientId" = $2 and changed_xid is not null`,
        [s.userId, s.clientId],
      ),
    };
  };

  it("revokePair rejects at every statement, revokes nothing, raises no unhandled error, and destroys the connection", async () => {
    await withUncaughtWatch(async (uncaught) => {
      // BEGIN, the pair lock, the consent delete, the orphan sweep, the fence bump, COMMIT: 6 statements.
      const probe = await seedPair();
      const seeded = await pairState(probe);
      assert.deepEqual(seeded, { consent: 1, grants: 1, refresh: 1, access: 1, fenced: 0 });
      const dry = killingPool(0);
      await revokePair(dry, probe.userId, probe.clientId);
      assert.equal(dry.seen.statements, 6);
      assert.deepEqual(await pairState(probe), { consent: 0, grants: 0, refresh: 0, access: 0, fenced: 1 });
      assert.deepEqual(
        dry.seen.destroyed,
        [undefined],
        "a healthy connection goes back to the pool as it is",
      );

      for (let at = 1; at <= 6; at += 1) {
        const s = await seedPair();
        const pool = killingPool(at);
        const outcome = await settle(revokePair(pool, s.userId, s.clientId));
        assert.ok(outcome.error, `backend ended before statement ${at}: the revocation rejected`);
        assert.deepEqual(await pairState(s), seeded, `before statement ${at}: nothing was revoked`);
        assert.equal(pool.seen.destroyed.length, 1);
        assert.ok(pool.seen.destroyed[0], `before statement ${at}: the connection is destroyed, not reused`);
        assert.deepEqual(uncaught, [], `before statement ${at}: no unhandled 'error' event`);
      }
      // The pool is usable after all of it: the destroyed connections were not handed out again.
      const after = await seedPair();
      await revokePair(victims, after.userId, after.clientId);
      assert.equal((await pairState(after)).consent, 0);
    });
  });

  // -- createClient --------------------------------------------------------------------------------
  const specFor = (/** @type {string} */ clientId) => {
    const v = /** @type {any} */ (
      validateCreateSpec(
        {
          clientId,
          name: "Synthetic client",
          redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
          actor: "operator-1",
        },
        { resource: RESOURCE },
      )
    );
    assert.equal(v.problem, undefined);
    return { row: v.row, link: v.link, specDigest: v.specDigest, actor: v.actor, script: "pool-client-test" };
  };
  const clientRows = async (/** @type {string} */ clientId) => ({
    client: await one(`select count(*) n from "oauthClient" where "clientId" = $1`, [clientId]),
    link: await one(`select count(*) n from "oauthClientResource" where "clientId" = $1`, [clientId]),
  });

  it("createClient rejects at every statement, creates nothing, raises no unhandled error, and destroys the connection", async () => {
    await withUncaughtWatch(async (uncaught) => {
      // On the created path: BEGIN, the read, the fence check, the client insert, the resource link insert,
      // COMMIT: 6 statements.
      const probeId = `pc-dry-${randomUUID().slice(0, 8)}`;
      const dry = killingPool(0);
      assert.deepEqual(await createClient(dry, specFor(probeId)), { result: "created" });
      assert.equal(dry.seen.statements, 6);
      assert.deepEqual(await clientRows(probeId), { client: 1, link: 1 });
      assert.deepEqual(dry.seen.destroyed, [undefined]);

      for (let at = 1; at <= 6; at += 1) {
        const id = `pc-kill${at}-${randomUUID().slice(0, 8)}`;
        const pool = killingPool(at);
        const outcome = await settle(createClient(pool, specFor(id)));
        assert.ok(outcome.error, `backend ended before statement ${at}: the creation rejected`);
        assert.deepEqual(
          await clientRows(id),
          { client: 0, link: 0 },
          `before statement ${at}: nothing created`,
        );
        assert.equal(pool.seen.destroyed.length, 1);
        assert.ok(pool.seen.destroyed[0], `before statement ${at}: the connection is destroyed, not reused`);
        assert.deepEqual(uncaught, [], `before statement ${at}: no unhandled 'error' event`);
      }
      // The same call retried on the pool is a plain creation: nothing was left behind.
      const retry = `pc-retry-${randomUUID().slice(0, 8)}`;
      assert.deepEqual(await createClient(victims, specFor(retry)), { result: "created" });
    });
  });

  it("createClient of a client that exists returns early, and a connection ended under that path is destroyed too", async () => {
    await withUncaughtWatch(async (uncaught) => {
      const id = `pc-existing-${randomUUID().slice(0, 8)}`;
      assert.deepEqual(await createClient(victims, specFor(id)), { result: "created" });
      // BEGIN, the read, ROLLBACK, then the early return: 3 statements.
      const dry = killingPool(0);
      assert.deepEqual(await createClient(dry, specFor(id)), { result: "unchanged" });
      assert.equal(dry.seen.statements, 3);
      assert.deepEqual(dry.seen.destroyed, [undefined]);
      for (let at = 1; at <= 3; at += 1) {
        const pool = killingPool(at);
        const outcome = await settle(createClient(pool, specFor(id)));
        assert.ok(outcome.error, `backend ended before statement ${at}: the call rejected`);
        assert.deepEqual(await clientRows(id), { client: 1, link: 1 }, `before statement ${at}: unchanged`);
        assert.equal(pool.seen.destroyed.length, 1);
        assert.ok(pool.seen.destroyed[0], `before statement ${at}: the connection is destroyed, not reused`);
        assert.deepEqual(uncaught, [], `before statement ${at}: no unhandled 'error' event`);
      }
      assert.deepEqual(await createClient(victims, specFor(id)), { result: "unchanged" });
    });
  });

  it("createClient that refuses a reused id, or that loses a concurrent create, rolls back before the client goes back to the pool", async () => {
    await withUncaughtWatch(async (uncaught) => {
      // refused_reused_id: the id has a pair fence row, which outlives the client it belonged to.
      const reused = `pc-reused-${randomUUID().slice(0, 8)}`;
      await admin.query(`insert into academy_oauth_pair_fence ("userId", "clientId") values ($1, $2)`, [
        randomUUID(),
        reused,
      ]);
      const refusing = killingPool(0);
      assert.deepEqual(await createClient(refusing, specFor(reused)), { result: "refused_reused_id" });
      // BEGIN, the read, the fence check, ROLLBACK.
      assert.equal(refusing.seen.statements, 4);
      assert.equal(refusing.seen.log.at(-1), "ROLLBACK", "the refusal ends the transaction it opened");
      assert.deepEqual(refusing.seen.destroyed, [undefined], "a healthy connection goes back as it is");
      assert.equal(
        await backendState(refusing.seen.pid),
        "idle",
        "the connection that went back to the pool is not inside a transaction",
      );
      assert.deepEqual(await clientRows(reused), { client: 0, link: 0 });

      // ins.rowCount === 0: another create commits the same id between the read and the insert.
      const racing = `pc-race-${randomUUID().slice(0, 8)}`;
      const spec = specFor(racing);
      const lose = killingPool(0, async (text) => {
        if (!text.startsWith('INSERT INTO "oauthClient" (')) return;
        assert.deepEqual(await createClient(victims, spec), { result: "created" });
      });
      assert.deepEqual(await createClient(lose, spec), { result: "unchanged" });
      // BEGIN, the read, the fence check, the insert that does nothing, the second read, ROLLBACK.
      assert.equal(lose.seen.statements, 6);
      assert.equal(lose.seen.log.at(-1), "ROLLBACK", "the lost race ends the transaction it opened");
      assert.deepEqual(lose.seen.destroyed, [undefined]);
      assert.equal(await backendState(lose.seen.pid), "idle");
      assert.deepEqual(await clientRows(racing), { client: 1, link: 1 });
      assert.deepEqual(uncaught, []);
    });
  });

  // -- runLedgerSweep ------------------------------------------------------------------------------
  /** One pair whose only candidate row is an orphaned ledger row older than the minimum age. */
  async function seedSweep() {
    // A clean slate: statements of the sweep depend on how many candidate pairs there are.
    await admin.query(`delete from academy_oauth_grant`);
    const s = await userAndClient();
    await admin.query(
      `insert into academy_oauth_grant (code_id, "userId", "clientId", "createdAt") values ($1, $2, $3, now() - interval '2 days')`,
      [`orphan-${s.userId}`, s.userId, s.clientId],
    );
    return s;
  }
  const ledgerRows = (/** @type {{ userId: string }} */ s) =>
    one(`select count(*) n from academy_oauth_grant where "userId" = $1`, [s.userId]);
  /** @param {any} pool */
  const sweep = (pool) => {
    /** @type {string[]} */
    const lines = [];
    return { lines, run: () => runLedgerSweep({ pool, log: (l) => lines.push(l) }) };
  };

  it("runLedgerSweep never leaves an unhandled error, changes nothing before its commit, and destroys the connection", async () => {
    await withUncaughtWatch(async (uncaught) => {
      // The lease, then the candidate scan (BEGIN, SET LOCAL, the scan, COMMIT), then the assertion tombstones
      // (BEGIN, SET LOCAL, DELETE, COMMIT), then the idle dynamic clients (the same, with a locking SELECT before
      // the DELETE), then the one pair (BEGIN, SET LOCAL, the sweep, COMMIT), then the unlock in `finally`: 19
      // statements. The last one runs after every commit, on a connection that may be dead, and its failure is
      // ignored.
      const probe = await seedSweep();
      const dry = killingPool(0);
      const dryRun = sweep(dry);
      const counts = await dryRun.run();
      assert.equal(dry.seen.statements, 19);
      assert.equal(counts.grants, 1);
      assert.equal(await ledgerRows(probe), 0);
      assert.deepEqual(
        dry.seen.destroyed,
        [undefined],
        "a healthy connection goes back to the pool as it is",
      );
      assert.equal(dryRun.lines.length, 1);

      for (let at = 1; at <= 19; at += 1) {
        const s = await seedSweep();
        const pool = killingPool(at);
        const run = sweep(pool);
        const outcome = await settle(run.run());
        if (at < 19) {
          assert.ok(outcome.error, `backend ended before statement ${at}: the run rejected`);
          assert.equal(await ledgerRows(s), 1, `before statement ${at}: nothing was swept`);
        } else {
          // Everything is committed, and only the release of the lease failed: as before, the run succeeds.
          assert.equal(outcome.error, undefined);
          assert.equal(outcome.value.grants, 1);
          assert.equal(await ledgerRows(s), 0);
        }
        assert.equal(pool.seen.destroyed.length, 1);
        assert.ok(pool.seen.destroyed[0], `before statement ${at}: the connection is destroyed, not reused`);
        assert.deepEqual(uncaught, [], `before statement ${at}: no unhandled 'error' event`);
        // As before, the count line is written in `finally`, also when the run rejected.
        assert.equal(run.lines.length, 1, `before statement ${at}: the count line`);
      }

      // The pool is usable after all of it, and the lease died with the destroyed sessions: a run now is
      // not skipped, and sweeps what the rejected runs left.
      const left = await seedSweep();
      const again = sweep(victims);
      const result = await again.run();
      assert.equal(result.skipped, undefined, "the lease of a destroyed connection is gone");
      assert.equal(result.grants, 1);
      assert.equal(await ledgerRows(left), 0);
    });
  });

  it("runLedgerSweep rolls back after a handled lock, deadlock or timeout error, so that the client goes back clean", async () => {
    await withUncaughtWatch(async (uncaught) => {
      const busy = (/** @type {string} */ code) => Object.assign(new Error(`injected ${code}`), { code });
      /** The sweep with one statement failing as `code`; returns what happened right after that statement. */
      const failOne = async (/** @type {RegExp} */ statement, /** @type {string} */ code) => {
        await seedSweep();
        const pool = killingPool(0, async (text) => {
          if (statement.test(text)) throw busy(code);
        });
        const run = sweep(pool);
        const counts = await run.run();
        const i = pool.seen.log.findIndex((t) => statement.test(t));
        assert.ok(i > 0, `the injected statement ${statement} was reached`);
        assert.equal(pool.seen.log[i + 1], "ROLLBACK", `after ${statement} failed as ${code}`);
        assert.deepEqual(pool.seen.destroyed, [undefined], "a handled error leaves the connection reusable");
        assert.equal(await backendState(pool.seen.pid), "idle");
        return counts;
      };
      // The candidate scan: a timed-out scan is one counted error and the run ends there.
      const scan = await failOne(/academy_oauth_sweep_candidates/, "57014");
      assert.equal(scan.errors, 1);
      assert.equal(scan.grants, 0);
      // The assertion tombstones: a busy table is counted and the run goes on to the pairs.
      const tomb = await failOne(/^DELETE FROM "oauthClientAssertion"/, "55P03");
      assert.equal(tomb.busy, 1);
      assert.equal(tomb.grants, 1, "the run went on to the pair");
      // The pair: a deadlock is a counted error; a lock timeout is a counted busy.
      const pair = await failOne(/academy_oauth_sweep_pair/, "40P01");
      assert.equal(pair.errors, 1);
      assert.equal(pair.grants, 0);
      const lock = await failOne(/academy_oauth_sweep_pair/, "55P03");
      assert.equal(lock.busy, 1);
      assert.deepEqual(uncaught, []);
    });
  });

  it("runLedgerSweep with no connection to lend logs nothing and rejects", async () => {
    const down = new Error("pool exhausted");
    /** @type {string[]} */
    const lines = [];
    await assert.rejects(
      runLedgerSweep({
        pool: {
          connect: async () => {
            throw down;
          },
        },
        log: (l) => lines.push(l),
      }),
      (err) => err === down,
    );
    assert.deepEqual(lines, []);
  });
});
