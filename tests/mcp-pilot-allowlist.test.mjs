/**
 * The MCP pilot's question list at boot (issue #746, R26 rows of T2): content/mcp-pilot-allowlist.yaml is read once
 * into `missing` (ENOENT only), `invalid` (every other failure) or `loaded` (1 to 30 well-formed entries of the pilot
 * course); the boot line names the state and nothing else; and only `loaded` lets anyone be eligible. Each row is
 * otherwise the valid pilot, so a row cannot pass by being off for another reason. No database.
 *
 * Control: a loader that falls back to an empty list that is on (`loaded` with no entries) on any failure; every
 * failure row then reads `loaded` and the pilot pair becomes eligible.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALLOWLIST_FILE, loadPilotAllowlist } from "../server/academy/session/content-gate.mjs";
import { createPracticeFromEnv, SESSION_READ_FLAG } from "../server/academy/session/mcp-practice.mjs";
import { PILOT_COURSE } from "../shared/mcp-pilot-allowlist.mjs";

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
    for (const line of b.lines) assert.equal(line.includes("q-0000"), false, "no id in a boot line");
  });
}

test("the list is the spec's file: content/mcp-pilot-allowlist.yaml", () => {
  assert.ok(ALLOWLIST_FILE.pathname.endsWith("/content/mcp-pilot-allowlist.yaml"));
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
    "the list is not read with the flag off",
  );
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
