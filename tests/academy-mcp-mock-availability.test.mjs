import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { Hono } from "hono";
import { loadAcademyCatalog } from "../server/academy/catalog.mjs";
import { createMcpRouter } from "../server/academy/mcp.mjs";
import { mockAvailability } from "../server/academy/session/mock-policy.mjs";
import { loadQuestionBank } from "../server/academy/session/question-bank.mjs";
import { projectMockAvailability, withMockAvailability } from "../server/academy/mock-availability.mjs";
import {
  FIXTURE_BUNDLE,
  FIXTURE_CATALOG,
  writeGeneratedFixture,
} from "./helpers/academy-generated-fixture.mjs";
import { SECRET } from "./helpers/session-fixture.mjs";
import { booted } from "./helpers/study-plan-pins.mjs";

// A7-D6 of issue #710, PR2a: `mockAvailability` on the public `academy_course` tool behind
// ACADEMY_MCP_MOCK_AVAILABILITY. Counts only; flag off is main, byte for byte (the capture of a booted app
// against tests/fixtures/mock-flag-off-capture.json, recorded from main a2a953c); flag on adds the counts to the
// course and nothing else, and the shipped catalogue view still reads the course. Synthetic data only.
const GOLDEN = JSON.parse(
  readFileSync(new URL("./fixtures/mock-flag-off-capture.json", import.meta.url), "utf8"),
);
const capture = (/** @type {Record<string, string>} */ env) =>
  booted("print-mock-flag-off-capture.mjs", "MOCK_FLAG_OFF_JSON=", {
    ACADEMY_SESSIONS: "on",
    ACADEMY_MCP: "on",
    ...env,
  });
const NOT_ON = ["true", "ON", "1", "off", " on", ""];

/** The anonymous /mcp router over a catalogue; one JSON-RPC call. */
function client(catalog) {
  const app = new Hono();
  app.route("/mcp", createMcpRouter(catalog));
  let n = 0;
  return async (method, params = {}) => {
    const res = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "cf-connecting-ip": `203.0.113.${(n++ % 250) + 1}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return { status: res.status, text: await res.text() };
  };
}
const course = async (call, courseId) => {
  const r = await call("tools/call", { name: "academy_course", arguments: { courseId } });
  return JSON.parse(r.text).result;
};

const plain = loadAcademyCatalog(writeGeneratedFixture());
const wrapped = withMockAvailability(plain);

describe("flag off is main, flag on adds the counts and only them", () => {
  for (const value of [undefined, ...NOT_ON]) {
    test(`ACADEMY_MCP_MOCK_AVAILABILITY ${JSON.stringify(value)}: the booted app answers the pinned bytes`, () => {
      const env = value === undefined ? {} : { ACADEMY_MCP_MOCK_AVAILABILITY: value };
      assert.deepEqual(capture(env), GOLDEN);
    });
  }

  test("flag on without ACADEMY_MCP: ignored, nothing of the MCP answers changes", () => {
    const base = capture({ ACADEMY_MCP: "off" });
    assert.deepEqual(capture({ ACADEMY_MCP: "off", ACADEMY_MCP_MOCK_AVAILABILITY: "on" }), base);
  });

  test("flag on in the booted app: tools/list, academy_catalog and the other probes keep main's bytes; the courses gain the counts", () => {
    const got = capture({ ACADEMY_MCP_MOCK_AVAILABILITY: "on" });
    assert.equal(got.length, GOLDEN.length);
    for (let i = 0; i < GOLDEN.length; i += 1) {
      const name = GOLDEN[i].name;
      if (name === "mcp academy_course course-one" || name === "mcp academy_course course-two") {
        assert.notDeepEqual(got[i], GOLDEN[i], `${name} must differ: it carries the counts`);
        const want = JSON.parse(GOLDEN[i].body).result.structuredContent;
        const now = JSON.parse(got[i].body).result.structuredContent;
        assert.ok(now.mockAvailability, name);
        const counts = structuredClone(now.mockAvailability);
        delete now.mockAvailability;
        assert.deepEqual(now, want, `${name}: everything but the counts is main's`);
        // The text content, which hosts also read, is main's too, and carries the same counts.
        const wantText = JSON.parse(JSON.parse(GOLDEN[i].body).result.content[0].text);
        const nowText = JSON.parse(JSON.parse(got[i].body).result.content[0].text);
        assert.deepEqual(
          nowText.mockAvailability,
          counts,
          `${name}: the text content carries the same counts`,
        );
        delete nowText.mockAvailability;
        assert.deepEqual(nowText, wantText, `${name}: the text content is main's but for the counts`);
      } else {
        assert.deepEqual(got[i], GOLDEN[i], name);
      }
    }
  });

  test("the check can fail: the flag on with the unwrapped catalogue would not differ, the wrapped one does", async () => {
    const a = await course(client(plain), "course-one");
    const b = await course(client(wrapped), "course-one");
    assert.equal(a.structuredContent.mockAvailability, undefined);
    assert.notDeepEqual(a, b);
  });
});

describe("the counts", () => {
  test("course-one: every domain has its quota; the exact shape and values", async () => {
    const { structuredContent: c } = await course(client(wrapped), "course-one");
    assert.deepEqual(c.mockAvailability, {
      available: true,
      reason: null,
      questionCount: 2,
      timeLimitMinutes: 10,
      discloseBankSize: true,
      bankSize: 3,
      domains: [
        { domainId: "domain-1", title: "First", need: 1, eligible: 2 },
        { domainId: "domain-2", title: "Second", need: 1, eligible: 1 },
      ],
      deficits: [],
    });
  });

  test("course-two: an empty bank is a deficit with the numbers, not a missing field", async () => {
    const { structuredContent: c } = await course(client(wrapped), "course-two");
    assert.deepEqual(c.mockAvailability, {
      available: false,
      reason: "deficit",
      questionCount: 30,
      timeLimitMinutes: 60,
      discloseBankSize: true,
      bankSize: 0,
      domains: [{ domainId: "domain-1", title: "Only", need: 30, eligible: 0 }],
      deficits: [{ domainId: "domain-1", need: 30, eligible: 0 }],
    });
  });

  test("counts only: no question id, text, option, key, source or revision anywhere in the answer", async () => {
    for (const id of ["course-one", "course-two"]) {
      const r = await course(client(wrapped), id);
      const text = JSON.stringify(r);
      for (const banned of [
        /q-fixture/,
        /Secret/,
        /Right/,
        /Wrong/,
        /explanation/i,
        /excerpt/,
        /example\.test/,
        /revision/i,
        /correct/i,
      ]) {
        assert.doesNotMatch(text, banned, `${id}: ${banned}`);
      }
      assert.deepEqual(Object.keys(r.structuredContent.mockAvailability).sort(), [
        "available",
        "bankSize",
        "deficits",
        "discloseBankSize",
        "domains",
        "questionCount",
        "reason",
        "timeLimitMinutes",
      ]);
    }
  });

  test("the unknown course and the list of courses are those of the unwrapped catalogue", async () => {
    const a = client(plain);
    const b = client(wrapped);
    assert.equal(
      (await b("tools/call", { name: "academy_course", arguments: { courseId: "nope" } })).text,
      (await a("tools/call", { name: "academy_course", arguments: { courseId: "nope" } })).text,
    );
    assert.equal(
      (await b("tools/call", { name: "academy_catalog", arguments: {} })).text,
      (await a("tools/call", { name: "academy_catalog", arguments: {} })).text,
    );
    assert.equal(
      (await b("tools/list")).text,
      (await a("tools/list")).text,
      "the schema and the description do not move",
    );
  });

  test("one function: the catalogue's counts equal the session bank's, course by course", () => {
    const dir = writeGeneratedFixture();
    const bank = loadQuestionBank({ dir, secret: SECRET });
    const catalog = withMockAvailability(loadAcademyCatalog(dir));
    for (const { id } of catalog.listCourses().courses) {
      const fromBank = mockAvailability(bank, id);
      assert.equal(fromBank.ok, true);
      assert.deepEqual(
        catalog.getCourse(id).mockAvailability,
        projectMockAvailability(/** @type {any} */ (fromBank)),
        id,
      );
    }
  });

  test("boundary: exactly the quota is available, one short is a deficit, a quota that does not sum is a mismatch", () => {
    /** @param {(c: any[]) => void} edit @param {any[]} [bundle] */
    const load = (edit, bundle = FIXTURE_BUNDLE) => {
      const catalog = structuredClone(FIXTURE_CATALOG);
      edit(catalog);
      return withMockAvailability(loadAcademyCatalog(writeGeneratedFixture({ bundle, catalog })));
    };
    // domain-1 holds two questions: a quota of 2 is exactly enough, 3 is one short.
    const exact = load((c) => {
      c[0].mock.domains[0].mockQuestions = 2;
      c[0].mock.questionCount = 3;
    });
    assert.equal(exact.getCourse("course-one").mockAvailability.available, true);
    const short = load((c) => {
      c[0].mock.domains[0].mockQuestions = 3;
      c[0].mock.questionCount = 4;
    });
    assert.deepEqual(short.getCourse("course-one").mockAvailability.deficits, [
      { domainId: "domain-1", need: 3, eligible: 2 },
    ]);
    const mismatch = load((c) => {
      c[0].mock.questionCount = 5;
    });
    const m = mismatch.getCourse("course-one").mockAvailability;
    assert.equal(m.available, false);
    assert.equal(m.reason, "quota_mismatch");
    assert.deepEqual(m.deficits, []);
  });

  test("could not observe is not unavailable: an unreadable mock block stops the wrap, it is never a course with no counts", () => {
    for (const edit of [
      (/** @type {any[]} */ c) => delete c[0].mock.discloseBankSize,
      (/** @type {any[]} */ c) => (c[0].mock.domains[0].mockQuestions = "1"),
      (/** @type {any[]} */ c) => delete c[0].mock.domains[0].mockQuestions,
      (/** @type {any[]} */ c) => (c[0].mock.timeLimitMinutes = 0),
    ]) {
      const catalog = structuredClone(FIXTURE_CATALOG);
      edit(catalog);
      let loaded;
      try {
        loaded = loadAcademyCatalog(writeGeneratedFixture({ catalog }));
      } catch {
        continue; // the catalogue itself refuses it: also an error, never a quiet course
      }
      assert.throws(() => withMockAvailability(loaded), /academy mock availability: course-one: /);
    }
  });
});

describe("the shipped catalogue view still reads a course that carries the counts", () => {
  const html = readFileSync(new URL("../server/academy/catalog-widget.html", import.meta.url), "utf8");
  const idLine = html.match(/^\s*const COURSE_ID = .*$/m)?.[0];
  const from = html.indexOf("const text = (value)");
  const to = html.indexOf("function element(");
  assert.ok(idLine && from > 0 && to > from, "the validation code of the view was found");
  const source = `${idLine}\n${html.slice(from, to)}\nparse;`;
  /** @type {(r: any) => any} */
  const parse = runInNewContext(source, {}, { timeout: 1000 });

  test("a course with and without the counts is a course, not an error", async () => {
    const call = client(wrapped);
    for (const id of ["course-one", "course-two"]) {
      const withCounts = (await course(call, id)).structuredContent;
      const without = { ...withCounts };
      delete without.mockAvailability;
      assert.equal(parse({ structuredContent: withCounts }).kind, "course", id);
      assert.deepEqual(parse({ structuredContent: withCounts }).course, withCounts);
      assert.equal(parse({ structuredContent: without }).kind, "course", id);
    }
  });

  test("the view still refuses what it refused (the check can fail)", () => {
    assert.equal(parse({ structuredContent: { id: "x" } }).kind, "error");
  });
});
