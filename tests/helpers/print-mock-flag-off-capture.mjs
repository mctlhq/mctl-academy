// Prints what the application booted in this environment answers to a fixed list of requests that a learner
// without the mock-exam flags can make (issue #710, proposal A7, PR2a): the practice routes and every refusal
// of a mock, the sixth route that only the flag mounts, GET /api/sign-in-options, and the anonymous MCP tools
// (tools/list, academy_catalog and academy_course of every course, a course that does not exist), on one line
// prefixed "MOCK_FLAG_OFF_JSON=". server/app.mjs reads its flags at import, so each flag state needs a process
// of its own.
//
// tests/fixtures/mock-flag-off-capture.json was recorded by running this file, unchanged, in a checkout of main
// a2a953c (which has no ACADEMY_MOCK_SESSIONS and no ACADEMY_MCP_MOCK_AVAILABILITY code). Regenerate it only when
// a change is meant to alter what a server without the two flags answers (an SDK bump, a security header, a
// route or tool change), and say so in that PR. It was regenerated when the tools gained `annotations.title`;
// only that field of tools/list moved.
//
//   <the same environment as the test> node tests/helpers/print-mock-flag-off-capture.mjs --write
//
// Needs the DATABASE_URL of a migrated database; it writes one synthetic learner. Ids, times and cookies are
// replaced by placeholders so that the bytes depend only on the server code and the SDKs.
import "./client-dist-fixture.mjs";
import { writeFileSync } from "node:fs";
import { writeGeneratedFixture } from "./academy-generated-fixture.mjs";

process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
const { app } = await import("../../server/app.mjs");
const { authedUser } = await import("./auth-test-helper.mjs");

const ORIGIN = "http://localhost:8080";
const { cookie } = await authedUser({ githubLogin: `flag-off-${Date.now()}` });
const UUID = "aaaaaaaa-0000-4000-8000-000000000001";
const UUID2 = "aaaaaaaa-0000-4000-8000-000000000002";

let ip = 1;
/** @param {string} text */
const normalize = (text) =>
  text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<time>");

/**
 * @param {string} name
 * @param {string} method
 * @param {string} path
 * @param {{ body?: unknown, cookie?: boolean, origin?: string | null, headers?: Record<string, string> }} [o]
 */
async function probe(
  name,
  method,
  path,
  { body, cookie: withCookie = false, origin = ORIGIN, headers = {} } = {},
) {
  /** @type {Record<string, string>} */
  const h = { "cf-connecting-ip": `198.51.100.${ip++}`, ...headers };
  if (withCookie) h.cookie = cookie;
  if (method === "POST") {
    if (origin !== null) h.origin = origin;
    if (body !== undefined && !h["content-type"]) h["content-type"] = "application/json";
  }
  const res = await app.request(path, {
    method,
    headers: h,
    body: method === "POST" && body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = normalize(await res.text());
  const got = Object.fromEntries(
    [...res.headers.entries()].filter(([k]) => !["set-cookie", "date"].includes(k)).sort(),
  );
  return { name, status: res.status, headers: got, body: text };
}

const P = "/api/practice-sessions";
const mockStart = { idempotencyKey: UUID, courseId: "course-one", mode: "mock_exam" };
const out = [];
out.push(await probe("sign-in-options", "GET", "/api/sign-in-options"));
out.push(await probe("start, no session", "POST", `${P}/start`, { body: mockStart }));
out.push(
  await probe("start, cross origin", "POST", `${P}/start`, { body: mockStart, origin: "http://evil.test" }),
);
out.push(await probe("start mock", "POST", `${P}/start`, { body: mockStart, cookie: true }));
out.push(
  await probe("start mock with extras", "POST", `${P}/start`, {
    body: { ...mockStart, filter: "all", size: 2 },
    cookie: true,
  }),
);
out.push(
  await probe("start, unknown mode", "POST", `${P}/start`, {
    body: { ...mockStart, mode: "nope" },
    cookie: true,
  }),
);
out.push(
  await probe("get mock by course", "GET", `${P}/session?courseId=course-one&mode=mock_exam`, {
    cookie: true,
  }),
);
out.push(await probe("get by course", "GET", `${P}/session?courseId=course-one`, { cookie: true }));
out.push(
  await probe(
    "get by course, repeated position",
    "GET",
    `${P}/session?courseId=course-one&position=1&position=2`,
    {
      cookie: true,
    },
  ),
);
out.push(
  await probe("get by course, position text", "GET", `${P}/session?courseId=course-one&position=x`, {
    cookie: true,
  }),
);
out.push(await probe("get unknown id", "GET", `${P}/session?sessionId=${UUID}`, { cookie: true }));
const submit = {
  sessionId: UUID,
  expectedSessionVersion: 1,
  questionId: "q-fixture0000001",
  questionRevision: "r",
  idempotencyKey: UUID2,
};
for (const action of ["clear", "flag", "unflag", "skip", "answer"]) {
  out.push(
    await probe(`submit ${action}`, "POST", `${P}/submit`, {
      body: { ...submit, action, ...(action === "answer" ? { optionId: "a" } : {}) },
      cookie: true,
    }),
  );
}
out.push(
  await probe("finish unknown", "POST", `${P}/finish`, {
    body: { sessionId: UUID, expectedSessionVersion: 1 },
    cookie: true,
  }),
);
out.push(await probe("results unknown", "GET", `${P}/results?sessionId=${UUID}`, { cookie: true }));
out.push(
  await probe("mock-availability", "GET", `${P}/mock-availability?courseId=course-one`, { cookie: true }),
);
out.push(await probe("mock-availability, no session", "GET", `${P}/mock-availability?courseId=course-one`));
out.push(
  await probe("mock-availability, POST", "POST", `${P}/mock-availability`, { body: {}, cookie: true }),
);

/** One JSON-RPC call to the anonymous /mcp endpoint. */
const rpc = (name, method, params) =>
  probe(name, "POST", "/mcp", {
    body: { jsonrpc: "2.0", id: 1, method, params },
    origin: null,
    headers: { accept: "application/json, text/event-stream" },
  });
out.push(await rpc("mcp tools/list", "tools/list", {}));
out.push(await rpc("mcp academy_catalog", "tools/call", { name: "academy_catalog", arguments: {} }));
for (const courseId of ["course-one", "course-two", "no-such-course"]) {
  out.push(
    await rpc(`mcp academy_course ${courseId}`, "tools/call", {
      name: "academy_course",
      arguments: { courseId },
    }),
  );
}

if (process.argv.includes("--write")) {
  writeFileSync(
    new URL("../fixtures/mock-flag-off-capture.json", import.meta.url),
    `${JSON.stringify(out, null, 2)}\n`,
  );
}
process.stdout.write(`\nMOCK_FLAG_OFF_JSON=${JSON.stringify(out)}\n`, () => process.exit(0));
