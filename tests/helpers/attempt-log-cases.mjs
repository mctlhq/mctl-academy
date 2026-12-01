import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { calculateProgressStats, latestPerQuestion } from "../../shared/progress.mjs";

const DOMAIN = "d1";
const T0 = "2026-03-01T00:00:00.000Z";

const byLogOrder = (a, b) => {
  const d = new Date(a.attemptedAt).getTime() - new Date(b.attemptedAt).getTime();
  if (d !== 0) return d;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};
const maxId = (rows) => rows.map((r) => r.id).reduce((m, id) => (id > m ? id : m));
const plain = (rows) => JSON.parse(JSON.stringify(rows));

/**
 * Fixed-shape uuids must still be unique per test: `attempts.id` is the primary
 * key, and T3 seeds twice while T4 reuses the same templates. Every template
 * carries `0000` as its second group; each test swaps in its own random group,
 * shared by all of its ids, so the first- and last-digit ordering the test
 * relies on is unchanged.
 */
const uniqueIds = () => {
  const group = randomUUID().slice(0, 4);
  return (/** @type {string} */ template) => `${template.slice(0, 9)}${group}${template.slice(13)}`;
};

/**
 * Parity cases shared by the Postgres and memory test files.
 *
 * @param {object} ctx
 * @param {"postgres" | "memory"} ctx.store
 * @param {() => Promise<string>} ctx.newUser  Returns a fresh learner id.
 * @param {(userId: string | null, rows: Array<{ id: string, questionId: string, domain: string, correct: boolean, attemptedAt: string }>) => Promise<void>} ctx.seed
 *   Inserts rows in the given order. The memory store ignores `id` (it mints
 *   random uuids) and uses `attemptedAt` as the clock.
 * @param {(userId: string) => Promise<any[]>} ctx.getUserAttempts
 * @param {(userId: string) => Promise<any[]>} ctx.getUserAttemptLog
 * @param {(userId: string, questionIds: string[]) => Promise<any[]>} ctx.getUserLatestAttemptsIn
 * @param {(userId: string) => Promise<any[]>} [ctx.restAttempts] GET /api/attempts for that learner.
 * @param {(userId: string) => Promise<any[]>} [ctx.rawRows] Raw SELECT of the learner's rows.
 */
export function attemptLogCases(ctx) {
  const {
    store,
    newUser,
    seed,
    getUserAttempts,
    getUserAttemptLog,
    getUserLatestAttemptsIn,
    restAttempts,
    rawRows,
  } = ctx;
  const pg = store === "postgres";
  const qs = [0, 1, 2, 3, 4].map((i) => `q${i}`);
  const bundle = qs.map((id) => ({ id, domain: DOMAIN }));

  // 5 questions x 20 rows, all with one timestamp. On Postgres the ids are
  // explicit; insertion order is max-id first for even questions and max-id
  // last for odd ones. The last inserted row is the only correct one, so the
  // old insertion-order rule would be caught wherever it differs from max id.
  function tiedRows() {
    const rows = [];
    qs.forEach((questionId, k) => {
      const ids = Array.from({ length: 20 }, () => randomUUID()).sort();
      const ordered = k % 2 === 0 ? [...ids].reverse() : ids;
      ordered.forEach((id, i) => {
        rows.push({ id, questionId, domain: DOMAIN, correct: i === 19, attemptedAt: T0 });
      });
    });
    return rows;
  }

  async function assertTieSelection(userId) {
    const log = await getUserAttemptLog(userId);
    const projected = latestPerQuestion(log);
    const picked = await getUserAttempts(userId);
    const rest = restAttempts ? await restAttempts(userId) : null;
    for (const questionId of qs) {
      const rows = log.filter((r) => r.questionId === questionId);
      assert.equal(rows.length, 20);
      const expected = rows.find((r) => r.id === maxId(rows));
      assert.equal(projected.find((r) => r.questionId === questionId).id, expected.id);
      assert.equal(picked.find((r) => r.questionId === questionId).correct, expected.correct);
      if (rest) assert.equal(rest.find((r) => r.questionId === questionId).correct, expected.correct);
    }
    const stats = calculateProgressStats(bundle, log);
    const expectedCorrect = qs.filter((questionId) => {
      const rows = log.filter((r) => r.questionId === questionId);
      return rows.find((r) => r.id === maxId(rows)).correct;
    }).length;
    assert.equal(stats.totalCorrect, expectedCorrect);
    assert.equal(stats.totalAttempted, 5);
    return { log, stats, picked };
  }

  test(`[${store}] T1 equal-timestamp rows resolve to the greatest id on every path`, async () => {
    const userId = await newUser();
    const rows = tiedRows();
    await seed(userId, rows);
    if (!pg) {
      const log = await getUserAttemptLog(userId);
      // Guard against a vacuous run: the last inserted row must not be the max id everywhere.
      const insertionDiffers = qs.some((questionId) => {
        const last = rows.filter((r) => r.questionId === questionId)[19];
        const stored = log.filter((r) => r.questionId === questionId);
        const lastInserted = stored.find((r) => r.correct === true);
        return lastInserted.id !== maxId(stored) && last.correct;
      });
      assert.ok(
        insertionDiffers,
        "non-discriminating draw: insertion order matched id order for every question",
      );
    }
    await assertTieSelection(userId);
  });

  test(`[${store}] T2 repeated reads are stable`, async () => {
    const userId = await newUser();
    await seed(userId, tiedRows());
    const first = await assertTieSelection(userId);
    for (let i = 0; i < 100; i++) {
      const log = await getUserAttemptLog(userId);
      assert.deepEqual(plain(log), plain(first.log));
      assert.deepEqual(plain(await getUserAttempts(userId)), plain(first.picked));
      assert.deepEqual(calculateProgressStats(bundle, log), first.stats);
    }
  });

  if (pg) {
    test(`[${store}] T3 rows that differ only below a millisecond keep database order`, async () => {
      for (const swapped of [false, true]) {
        const userId = await newUser();
        const uid = uniqueIds();
        const lo = uid("00000000-0000-4000-8000-000000000001");
        const hi = uid("ffffffff-0000-4000-8000-000000000001");
        await seed(userId, [
          {
            id: swapped ? hi : lo,
            questionId: "q0",
            domain: DOMAIN,
            correct: false,
            attemptedAt: "2026-03-01T00:00:00.000300Z",
          },
          {
            id: swapped ? lo : hi,
            questionId: "q0",
            domain: DOMAIN,
            correct: true,
            attemptedAt: "2026-03-01T00:00:00.000700Z",
          },
        ]);
        const log = await getUserAttemptLog(userId);
        assert.equal(log[0].attemptedAt.getTime(), log[1].attemptedAt.getTime());
        assert.equal(latestPerQuestion(log)[0].correct, true);
        assert.equal((await getUserAttempts(userId))[0].correct, true);
        if (restAttempts) assert.equal((await restAttempts(userId))[0].correct, true);
      }
    });
  }

  test(`[${store}] T4 the log is ordered attempted_at ASC, id ASC`, async () => {
    const userId = await newUser();
    const uid = uniqueIds();
    const fixed = [
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-0000000000f0",
      "7fffffff-0000-4000-8000-000000000001",
      "80000000-0000-4000-8000-000000000001",
      "f0000000-0000-4000-8000-000000000001",
      "ffffffff-0000-4000-8000-0000000000ff",
    ].map(uid);
    const rows = [];
    fixed.forEach((id, i) => {
      rows.push({ id, questionId: `q${i % 3}`, domain: DOMAIN, correct: i % 2 === 0, attemptedAt: T0 });
    });
    fixed.forEach((id, i) => {
      rows.push({
        // Distinct from every tied id: only the fourth group changes, so this
        // mapping is injective (the old first-digit swap mapped 00000000-
        // and 80000000- to the same id).
        id: `${id.slice(0, 19)}9000${id.slice(23)}`,
        questionId: `q${i % 3}`,
        domain: DOMAIN,
        correct: false,
        attemptedAt: i % 2 === 0 ? "2026-03-01T00:00:05.000Z" : "2026-02-28T23:59:55.000Z",
      });
    });
    await seed(userId, [...rows].reverse());
    const log = await getUserAttemptLog(userId);
    assert.equal(log.length, rows.length);
    assert.deepEqual(plain(log), plain([...log].sort(byLogOrder)));
    for (const r of log) {
      assert.deepEqual(Object.keys(r).sort(), ["attemptedAt", "correct", "domain", "id", "questionId"]);
    }
    if (pg) {
      const tied = log.filter((r) => r.attemptedAt.getTime() === new Date(T0).getTime()).map((r) => r.id);
      assert.deepEqual(tied, [...fixed].sort());
    }
  });

  test(`[${store}] T5 attempts outside the bundle are excluded and nothing is modified`, async () => {
    const userId = await newUser();
    await seed(userId, [
      { id: randomUUID(), questionId: "q0", domain: DOMAIN, correct: true, attemptedAt: T0 },
      { id: randomUUID(), questionId: "gone", domain: "other", correct: false, attemptedAt: T0 },
    ]);
    const before = plain(await getUserAttemptLog(userId));
    const rawBefore = rawRows ? plain(await rawRows(userId)) : null;
    const stats = calculateProgressStats(bundle, before);
    assert.equal(stats.totalAttempted, 1);
    assert.equal(stats.totalCorrect, 1);
    assert.equal(stats.totalMistakes, 0);
    assert.equal(stats.totalUnseen, 4);
    assert.equal(before.length, 2);
    assert.deepEqual(plain(await getUserAttemptLog(userId)), before);
    if (rawRows) assert.deepEqual(plain(await rawRows(userId)), rawBefore);
  });

  test(`[${store}] T6 per-user isolation and read-only reads`, async () => {
    const a = await newUser();
    const b = await newUser();
    await seed(a, [{ id: randomUUID(), questionId: "q0", domain: DOMAIN, correct: true, attemptedAt: T0 }]);
    await seed(b, [
      { id: randomUUID(), questionId: "q0", domain: DOMAIN, correct: false, attemptedAt: T0 },
      { id: randomUUID(), questionId: "q1", domain: DOMAIN, correct: false, attemptedAt: T0 },
    ]);
    await seed(null, [
      { id: randomUUID(), questionId: "q0", domain: DOMAIN, correct: false, attemptedAt: T0 },
    ]);

    const log = await getUserAttemptLog(a);
    assert.equal(log.length, 1);
    assert.equal(log[0].correct, true);
    const picked = await getUserAttempts(a);
    assert.equal(picked.length, 1);
    assert.equal(picked[0].correct, true);

    const snapshot = plain(log);
    log[0].correct = false;
    log.push({ id: "x" });
    picked[0].correct = false;
    assert.deepEqual(plain(await getUserAttemptLog(a)), snapshot);
    assert.equal((await getUserAttempts(a))[0].correct, true);
    assert.equal((await getUserAttemptLog(b)).length, 2);
  });

  test(`[${store}] T7 an empty log gives [] and all-unseen stats`, async () => {
    const userId = await newUser();
    assert.deepEqual(await getUserAttemptLog(userId), []);
    assert.deepEqual(await getUserAttempts(userId), []);
    const stats = calculateProgressStats(bundle, await getUserAttemptLog(userId));
    assert.equal(stats.totalAttempted, 0);
    assert.equal(stats.totalUnseen, 5);
  });

  // ---- getUserLatestAttemptsIn (#667): the bounded read of academy_get_progress.

  const instant = (r) => new Date(r.attemptedAt).getTime();
  const shape = (rows) =>
    rows.map((r) => ({ questionId: r.questionId, domain: r.domain, correct: r.correct, at: instant(r) }));
  /** What the bounded read must return: the full log's latest row per scope question. */
  async function oracle(userId, ids) {
    const scope = new Set(ids);
    return shape(
      latestPerQuestion(await getUserAttemptLog(userId)).filter((r) => scope.has(r.questionId)),
    ).sort((a, b) => (a.questionId < b.questionId ? -1 : a.questionId > b.questionId ? 1 : 0));
  }

  test(`[${store}] T2 latest-in: equal timestamps resolve to the greatest id, like every other path`, async () => {
    const userId = await newUser();
    await seed(userId, tiedRows());
    const got = await getUserLatestAttemptsIn(userId, qs);
    assert.equal(got.length, 5);
    assert.deepEqual(shape(got), await oracle(userId, qs));
    const log = await getUserAttemptLog(userId);
    for (const questionId of qs) {
      const rows = log.filter((r) => r.questionId === questionId);
      const expected = rows.find((r) => r.id === maxId(rows));
      assert.equal(got.find((r) => r.questionId === questionId).correct, expected.correct);
    }
    for (const r of got)
      assert.deepEqual(Object.keys(r).sort(), ["attemptedAt", "correct", "domain", "questionId"]);
  });

  if (pg) {
    test(`[${store}] T2 latest-in: rows that differ only below a millisecond keep database order`, async () => {
      for (const swapped of [false, true]) {
        const userId = await newUser();
        const uid = uniqueIds();
        const lo = uid("00000000-0000-4000-8000-000000000001");
        const hi = uid("ffffffff-0000-4000-8000-000000000001");
        await seed(userId, [
          {
            id: swapped ? hi : lo,
            questionId: "q0",
            domain: DOMAIN,
            correct: false,
            attemptedAt: "2026-03-01T00:00:00.000300Z",
          },
          {
            id: swapped ? lo : hi,
            questionId: "q0",
            domain: DOMAIN,
            correct: true,
            attemptedAt: "2026-03-01T00:00:00.000700Z",
          },
        ]);
        assert.equal((await getUserLatestAttemptsIn(userId, ["q0"]))[0].correct, true);
      }
    });
  }

  test(`[${store}] T2 latest-in: retired and unknown ids in the history are not returned`, async () => {
    const userId = await newUser();
    await seed(userId, [
      { id: randomUUID(), questionId: "q0", domain: DOMAIN, correct: true, attemptedAt: T0 },
      { id: randomUUID(), questionId: "retired", domain: "old", correct: false, attemptedAt: T0 },
      { id: randomUUID(), questionId: "unknown", domain: "old", correct: true, attemptedAt: T0 },
    ]);
    const got = await getUserLatestAttemptsIn(userId, qs);
    assert.deepEqual(shape(got), [{ questionId: "q0", domain: DOMAIN, correct: true, at: Date.parse(T0) }]);
    // Asking for the retired id returns it: the scope, not the read, decides what counts.
    assert.deepEqual(
      (await getUserLatestAttemptsIn(userId, ["retired"])).map((r) => r.questionId),
      ["retired"],
    );
  });

  test(`[${store}] T2 latest-in: an unanswered scope id yields no row, an empty scope yields []`, async () => {
    const userId = await newUser();
    await seed(userId, [
      { id: randomUUID(), questionId: "q1", domain: DOMAIN, correct: true, attemptedAt: T0 },
    ]);
    assert.deepEqual(
      (await getUserLatestAttemptsIn(userId, ["q0", "q1", "q9"])).map((r) => r.questionId),
      ["q1"],
    );
    assert.deepEqual(await getUserLatestAttemptsIn(userId, []), []);
    assert.deepEqual(await getUserLatestAttemptsIn(await newUser(), qs), []);
    await assert.rejects(() => getUserLatestAttemptsIn(userId, /** @type {any} */ ("q1")), TypeError);
    await assert.rejects(() => getUserLatestAttemptsIn(userId, /** @type {any} */ ([1])), TypeError);
  });

  test(`[${store}] T2 latest-in: a repeated scope id never returns a duplicate row`, async () => {
    const userId = await newUser();
    await seed(userId, [
      { id: randomUUID(), questionId: "q0", domain: DOMAIN, correct: false, attemptedAt: T0 },
      {
        id: randomUUID(),
        questionId: "q0",
        domain: DOMAIN,
        correct: true,
        attemptedAt: "2026-03-02T00:00:00.000Z",
      },
    ]);
    const got = await getUserLatestAttemptsIn(userId, ["q0", "q0", "q0"]);
    assert.equal(got.length, 1);
    assert.equal(got[0].correct, true);
  });

  test(`[${store}] T2 latest-in: another learner's rows are never returned, and reads change nothing`, async () => {
    const a = await newUser();
    const b = await newUser();
    await seed(a, [{ id: randomUUID(), questionId: "q0", domain: DOMAIN, correct: true, attemptedAt: T0 }]);
    await seed(b, [
      {
        id: randomUUID(),
        questionId: "q0",
        domain: DOMAIN,
        correct: false,
        attemptedAt: "2026-03-05T00:00:00.000Z",
      },
      { id: randomUUID(), questionId: "q1", domain: DOMAIN, correct: false, attemptedAt: T0 },
    ]);
    await seed(null, [
      { id: randomUUID(), questionId: "q2", domain: DOMAIN, correct: false, attemptedAt: T0 },
    ]);
    const got = await getUserLatestAttemptsIn(a, qs);
    assert.deepEqual(shape(got), [{ questionId: "q0", domain: DOMAIN, correct: true, at: Date.parse(T0) }]);
    const snapshot = plain(got);
    got[0].correct = false;
    got.push({ questionId: "x" });
    assert.deepEqual(plain(await getUserLatestAttemptsIn(a, qs)), snapshot);
    assert.equal((await getUserLatestAttemptsIn(b, qs)).length, 2);
  });

  // A small seeded generator: the same logs on every run and on both stores.
  function prng(seedValue) {
    let x = seedValue >>> 0;
    return () => {
      x = (x + 0x6d2b79f5) >>> 0;
      let t = x;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  test(`[${store}] T3 property parity: scoped latest rows give the stats of the full log and of GET /api/attempts`, async () => {
    const rnd = prng(667);
    const pick = (n) => Math.floor(rnd() * n);
    const names = [...qs, "q5", "q6", "q7", "q8", "q9", "retired-a", "retired-b"];
    const domainOf = (id) => `d${Number(id.replace(/\D/g, "") || 0) % 3}`;
    // Few distinct instants, so that ties are frequent.
    const instants = Array.from({ length: 6 }, (_, i) => new Date(Date.parse(T0) + i * 1000).toISOString());
    for (let round = 0; round < 25; round++) {
      const userId = await newUser();
      const rows = Array.from({ length: pick(80) }, () => {
        const questionId = names[pick(names.length)];
        return {
          id: randomUUID(),
          questionId,
          domain: domainOf(questionId),
          correct: rnd() < 0.5,
          attemptedAt: instants[pick(instants.length)],
        };
      });
      await seed(userId, rows);
      const scopeIds = names.filter((id) => !id.startsWith("retired") && rnd() < 0.8);
      const scope = scopeIds.map((id) => ({ id, domain: domainOf(id) }));
      const titles = { d0: "Zero", d1: "One", d2: "Two" };
      const bounded = await getUserLatestAttemptsIn(userId, scopeIds);
      assert.ok(bounded.length <= scopeIds.length);
      assert.equal(new Set(bounded.map((r) => r.questionId)).size, bounded.length);
      const viaFull = calculateProgressStats(scope, await getUserAttemptLog(userId), titles);
      assert.deepEqual(calculateProgressStats(scope, bounded, titles), viaFull, `round ${round}`);
      assert.deepEqual(calculateProgressStats(scope, await getUserAttempts(userId), titles), viaFull);
      if (restAttempts) {
        assert.deepEqual(calculateProgressStats(scope, await restAttempts(userId), titles), viaFull);
      }
    }
  });
}
