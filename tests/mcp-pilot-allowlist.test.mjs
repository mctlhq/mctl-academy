/**
 * The MCP pilot's question list at boot (issue #746, R26 rows of T2): content/mcp-pilot-allowlist.yaml is read once
 * into `missing` (ENOENT only), `invalid` (every other failure) or `loaded` (1 to 30 well-formed entries of the pilot
 * course); the boot line names the state and nothing else; and only `loaded` lets anyone be eligible. Each row is
 * otherwise the valid pilot, so a row cannot pass by being off for another reason. Only the boot test, which starts the
 * server in its own process, needs a database.
 *
 * Each row also checks the OAuth scope gate's read phase, which needs the same `loaded` state.
 *
 * Control: a loader that falls back to an empty list that is on (`loaded` with no entries) on any failure; every
 * failure row then reads `loaded` and the pilot pair becomes eligible.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ALLOWLIST_FILE,
  isPermittedEntry,
  loadPilotAllowlist,
} from "../server/academy/session/content-gate.mjs";
import { loadQuestionBank } from "../server/academy/session/question-bank.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createPracticeFromEnv, SESSION_READ_FLAG } from "../server/academy/session/mcp-practice.mjs";
import { PILOT_COURSE } from "../shared/mcp-pilot-allowlist.mjs";
import { practiceFlagsFromEnv } from "../server/academy/practice-gate.mjs";

/** Every switch of the read phase exactly `on`: only the list state can keep the scope gate's read phase off. */
const GATE_ON = {
  ACADEMY_MCP_AUTH: "on",
  ACADEMY_PRACTICE_SCOPES: "on",
  ACADEMY_SESSIONS: "on",
  ACADEMY_MCP_SESSION_READ: "on",
};

const dir = mkdtempSync(join(tmpdir(), "academy-allowlist-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const CHATGPT = "https://chatgpt.com/oauth/client.json";
const PILOT = "pilot-user-id";
const NOW = new Date("2026-12-20T10:00:00Z");
const DIGEST = `sha256:${"0".repeat(64)}`;
const id = (/** @type {number} */ n) => `q-${String(n).padStart(12, "0")}`;
const doc = (questions, over = {}) =>
  JSON.stringify({ schema_version: 1, course: PILOT_COURSE, questions, ...over });
const entries = (/** @type {number} */ n) =>
  Array.from({ length: n }, (_, i) => ({ id: id(i), disclosure: DIGEST }));

let fileSeq = 0;
/** @param {string | null} text null: no file at all */
function fileWith(text) {
  const path = join(dir, `list-${fileSeq++}.yaml`);
  if (text !== null) writeFileSync(path, text);
  return path;
}

/**
 * @param {string} path
 * @returns {{ state: string, lines: string[], eligible: Promise<boolean> }}
 */
function boot(path) {
  /** @type {string[]} */
  const lines = [];
  const adapter = createPracticeFromEnv({
    env: {
      [SESSION_READ_FLAG]: "on",
      ACADEMY_MCP_PILOT_START: "2026-12-09",
      ACADEMY_MCP_PILOT_USER: PILOT,
      ACADEMY_MCP_PILOT_CLIENT: CHATGPT,
    },
    authPool: { query: async () => ({ rows: [] }) },
    mcpAuthConfig: { publicBaseUrl: "http://localhost:8080", practice: true },
    sessionsOn: true,
    runtime: () => ({ service: {}, bank: {} }),
    allowlistFile: path,
    now: () => NOW,
    warn: (l) => lines.push(l),
    log: (l) => lines.push(l),
  });
  assert.ok(adapter, "READ on with every requirement builds the adapter");
  return {
    state: loadPilotAllowlist(path).state,
    lines,
    eligible: adapter.resolve({ clientId: CHATGPT, extra: { userId: PILOT } }),
  };
}

/** @type {Array<[string, string | null | (() => string), "missing" | "invalid" | "loaded"]>} */
const ROWS = [
  ["one listed question (the valid template)", doc(entries(1)), "loaded"],
  ["thirty listed questions", doc(entries(30)), "loaded"],
  ["no file", null, "missing"],
  [
    "a directory where the file should be (a read error that is not ENOENT)",
    () => {
      const path = join(dir, `as-dir-${fileSeq++}.yaml`);
      mkdirSync(path);
      return path;
    },
    "invalid",
  ],
  ["an empty file", "", "invalid"],
  ["unparsable YAML", "schema_version: [1\n", "invalid"],
  [
    "a duplicate key",
    `schema_version: 1\nschema_version: 1\ncourse: ${PILOT_COURSE}\nquestions: []\n`,
    "invalid",
  ],
  ["another course", doc(entries(1), { course: "physical-ai" }), "invalid"],
  ["schema_version 2", doc(entries(1), { schema_version: 2 }), "invalid"],
  ["an extra key", doc(entries(1), { note: "x" }), "invalid"],
  ["questions not a list", doc(/** @type {any} */ ({ a: 1 })), "invalid"],
  ["no entries", doc([]), "invalid"],
  ["31 entries", doc(entries(31)), "invalid"],
  ["a duplicate id", doc([...entries(1), ...entries(1)]), "invalid"],
  ["a bad id", doc([{ id: "q-ABC", disclosure: DIGEST }]), "invalid"],
  ["a bare hex digest", doc([{ id: id(1), disclosure: "0".repeat(64) }]), "invalid"],
  ["an upper-case digest", doc([{ id: id(1), disclosure: `sha256:${"A".repeat(64)}` }]), "invalid"],
  ["an entry with an extra field", doc([{ id: id(1), disclosure: DIGEST, note: "x" }]), "invalid"],
];

for (const [label, content, expected] of ROWS) {
  test(`R26: ${label} is ${expected}, logged as such, and only loaded lets the pair in`, async () => {
    const path = typeof content === "function" ? content() : fileWith(content);
    const b = boot(path);
    assert.equal(b.state, expected, label);
    assert.ok(b.lines.includes(`[boot] allowlist: ${expected}`), b.lines.join("\n"));
    assert.equal(await b.eligible, expected === "loaded", `${label}: eligibility`);
    // The OAuth scope gate reads the same state: no practice scope unless the list is loaded.
    const flags = practiceFlagsFromEnv(GATE_ON, b.state);
    assert.equal(flags.read, expected === "loaded", `${label}: the scope gate's read phase`);
    for (const line of b.lines) assert.equal(line.includes("q-0000"), false, "no id in a boot line");
  });
}

test("the list is the spec's file: content/mcp-pilot-allowlist.yaml", () => {
  assert.ok(ALLOWLIST_FILE.pathname.endsWith("/content/mcp-pilot-allowlist.yaml"));
});

// The owner's list itself (PR6), on the server's side: the real file loads, and the bank built from this tree's content
// permits every entry, so no listed question is refused at run time. The lint checks the same file in CI. Controls:
// change one character of a listed digest, or move the file away (the state is then `missing`).
test("the repository's list is loaded and the server's bank permits every entry", () => {
  const list = loadPilotAllowlist();
  assert.equal(list.state, "loaded");
  const out = mkdtempSync(join(dir, "real-"));
  const build = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../scripts/build-content-bundle.mjs", import.meta.url))],
    {
      env: {
        ...process.env,
        ACADEMY_BUNDLE_OUT: join(out, "web", "content-bundle.json"),
        ACADEMY_CATALOG_OUT: join(out, "web", "course-catalog.json"),
        ACADEMY_SERVER_GENERATED_DIR: join(out, "generated"),
      },
      encoding: "utf8",
    },
  );
  assert.equal(build.status, 0, `${build.stdout}${build.stderr}`);
  const bank = loadQuestionBank({ dir: join(out, "generated"), secret: "allowlist-test-secret" });
  const refused = [...list.entries.keys()].filter((q) => !isPermittedEntry(list, bank.getQuestion(q)));
  assert.deepEqual(refused, []);
});

test("a loaded list is frozen to its course and entries", () => {
  const list = loadPilotAllowlist(fileWith(doc(entries(2))));
  assert.equal(list.state, "loaded");
  assert.equal(list.course, PILOT_COURSE);
  assert.deepEqual([...list.entries.keys()], [id(0), id(1)]);
  assert.ok(Object.isFrozen(list));
});

test("the boot: without its requirements the flag is ignored and nothing is read", async () => {
  /** @type {string[]} */
  const warns = [];
  const base = {
    env: { [SESSION_READ_FLAG]: "on" },
    authPool: { query: async () => ({ rows: [] }) },
    runtime: () => undefined,
    warn: (/** @type {string} */ l) => warns.push(l),
    log: (/** @type {string} */ l) => warns.push(l),
    allowlistFile: join(dir, "never-read.yaml"),
  };
  const config = { publicBaseUrl: "http://localhost:8080", practice: true };
  assert.equal(createPracticeFromEnv({ ...base, mcpAuthConfig: undefined, sessionsOn: true }), undefined);
  assert.equal(
    createPracticeFromEnv({ ...base, mcpAuthConfig: { publicBaseUrl: "x" }, sessionsOn: true }),
    undefined,
  );
  assert.equal(createPracticeFromEnv({ ...base, mcpAuthConfig: config, sessionsOn: false }), undefined);
  for (const notOn of [undefined, "ON", " on", "on ", "true", "1"]) {
    assert.equal(
      createPracticeFromEnv({
        ...base,
        env: notOn === undefined ? {} : { [SESSION_READ_FLAG]: notOn },
        mcpAuthConfig: config,
        sessionsOn: true,
      }),
      undefined,
      `READ=${JSON.stringify(notOn)} is off`,
    );
  }
  assert.ok(warns.some((w) => w.includes("ACADEMY_PRACTICE_SCOPES")));
  assert.ok(warns.some((w) => w.includes("ACADEMY_SESSIONS")));
  assert.ok(warns.some((w) => w.includes("ACADEMY_MCP_AUTH")));
  assert.equal(
    warns.some((w) => w.includes("allowlist")),
    false,
    "the adapter reads no list of its own with the flag off: the boot's one load is the server's (next test)",
  );
});

// The boot itself, in its own process (server/app.mjs): the list is read and its state logged once at every boot, whatever the flags
// say (rollout step 2 checks the line before READ is on), and the scope gate's read phase follows that same state.
// The repository's own list is `loaded` (the test above), so a row boots on a file that does not exist: without it a
// gate that ignores the list would pass. Controls: logging the list only with ACADEMY_MCP_SESSION_READ on (the READ-off
// rows lose their line), and a boot that gives the gate `loaded` whatever the list is (server/auth.mjs; the read flag of
// the missing-list row becomes true).
test("the boot: `[boot] allowlist: <state>` once with READ off and on, and the gate's read phase follows it", async (t) => {
  const db = await createThrowawayDb();
  if (db.skip) return t.skip(db.skip);
  t.after(() => db.drop());
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const generatedDir = writeGeneratedFixture();
  t.after(() => rmSync(generatedDir, { recursive: true, force: true }));
  const PHASE = {
    ACADEMY_MCP: "on",
    ACADEMY_MCP_AUTH: "on",
    ACADEMY_PRACTICE_SCOPES: "on",
    ACADEMY_SESSIONS: "on",
    PUBLIC_BASE_URL: "http://localhost:8080",
    BETTER_AUTH_URL: "http://localhost:8080",
  };
  const READ_ON = { ...PHASE, ACADEMY_MCP_SESSION_READ: "on" };
  const noFile = fileWith(null);
  /** @type {Array<[string, Record<string, string | undefined>, { read: boolean } | null, string, string?]>} */
  const rows = [
    ["every flag unset", {}, null, "loaded"],
    ["the latch on, READ off", { ...PHASE, ACADEMY_MCP_SESSION_READ: undefined }, { read: false }, "loaded"],
    ["READ on", READ_ON, { read: true }, "loaded"],
    ["READ on, no list file", READ_ON, { read: false }, "missing", noFile],
  ];
  const FLAGS = [
    "ACADEMY_MCP",
    "ACADEMY_MCP_AUTH",
    "ACADEMY_PRACTICE_SCOPES",
    "ACADEMY_SESSIONS",
    "ACADEMY_MCP_SESSION_READ",
    "ACADEMY_MCP_SESSION_WRITE",
  ];
  for (const [label, extra, gate, state, listFile] of rows) {
    const env = {
      ...process.env,
      DATABASE_URL: db.url,
      // server/generated is gitignored and absent in CI; the boot needs a catalog to start.
      ACADEMY_MCP_GENERATED_DIR: generatedDir,
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? "ci-test-secret-not-used-in-production",
      ...extra,
    };
    for (const name of FLAGS) if (!(name in extra) || extra[name] === undefined) delete env[name];
    const r = spawnSync(
      process.execPath,
      [
        "--import",
        "./tests/helpers/client-dist-fixture.mjs",
        "tests/helpers/print-auth-boot.mjs",
        ...(listFile ? [listFile] : []),
      ],
      { cwd: repoRoot, env, encoding: "utf8", timeout: 60_000 },
    );
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    const out = `${r.stdout}\n${r.stderr}`;
    const lines = out.split("\n").filter((l) => l.startsWith("[boot] allowlist:"));
    assert.deepEqual(lines, [`[boot] allowlist: ${state}`], `${label}: exactly one list line`);
    const marked = r.stdout.split("\n").find((l) => l.startsWith("GATE "));
    assert.ok(marked, r.stdout);
    const flags = JSON.parse(marked.slice("GATE ".length));
    if (gate === null) assert.equal(flags, null, label);
    else assert.equal(flags.read, gate.read, label);
  }
});

test("a pilot value out of range is the same as none, with the list loaded", async () => {
  const path = fileWith(doc(entries(1)));
  /** @type {Array<[Record<string, string>, boolean]>} */
  const rows = [
    [{}, true],
    [{ ACADEMY_MCP_PILOT_USER: "*" }, false],
    [{ ACADEMY_MCP_PILOT_START: "2026-12-08" }, false],
    [{ ACADEMY_MCP_PILOT_CLAUDE_FROM: "2026-12-09" }, false],
  ];
  for (const [env, expected] of rows) {
    const adapter = createPracticeFromEnv({
      env: {
        [SESSION_READ_FLAG]: "on",
        ACADEMY_MCP_PILOT_START: "2026-12-09",
        ACADEMY_MCP_PILOT_USER: PILOT,
        ACADEMY_MCP_PILOT_CLIENT: CHATGPT,
        ...env,
      },
      authPool: { query: async () => ({ rows: [] }) },
      mcpAuthConfig: { publicBaseUrl: "http://localhost:8080", practice: true },
      sessionsOn: true,
      runtime: () => ({ service: {}, bank: {} }),
      allowlistFile: path,
      now: () => NOW,
      warn: () => {},
      log: () => {},
    });
    assert.equal(
      await adapter?.resolve({ clientId: CHATGPT, extra: { userId: PILOT } }),
      expected,
      JSON.stringify(env),
    );
  }
});

// Practice for everyone (ACADEMY_MCP_PRACTICE_OPEN on): the open list reads no file and permits every question the
// loaded bank holds, of every course, and nothing the bank does not hold. Controls: make isPermittedEntry ignore
// `open` (only the pilot course is then permitted, and the second course below is refused); let it accept undefined.
test("the open list permits every question of the bank, of every course, and nothing else", async () => {
  const { openPracticeList, createCandidateFilter } =
    await import("../server/academy/session/content-gate.mjs");
  const { mockBankOf, mockCourse } = await import("./helpers/mock-fixture.mjs");
  const { cleanBanks } = await import("./helpers/session-fixture.mjs");
  try {
    const bank = mockBankOf([
      mockCourse("course-m", [{ need: 1, bank: 3 }]),
      mockCourse("course-n", [{ need: 1, bank: 2 }]),
    ]);
    const list = openPracticeList();
    assert.equal(list.state, "loaded");
    assert.equal(list.open, true);
    assert.ok(Object.isFrozen(list));
    for (const courseId of ["course-m", "course-n"]) {
      const listed = bank.listQuestions(courseId) ?? [];
      assert.ok(listed.length > 0, courseId);
      for (const entry of listed) assert.equal(isPermittedEntry(list, entry), true, entry.id);
      const filtered = createCandidateFilter({ bank, allowlist: () => list })(courseId);
      assert.deepEqual(
        (filtered.listQuestions(courseId) ?? []).map((e) => e.id),
        listed.map((e) => e.id),
      );
    }
    assert.equal(isPermittedEntry(list, undefined), false, "a question the bank does not hold");
    assert.equal(isPermittedEntry({ ...list, state: "invalid" }, bank.listQuestions("course-m")?.[0]), false);
  } finally {
    cleanBanks();
  }
});
