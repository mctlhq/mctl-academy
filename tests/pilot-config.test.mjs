/**
 * The practice pilot's deploy-time values (issue #746, design.md "Deploy-time values"; tasks.md T1, T2, T4).
 *
 * T1 pins the window, W and C at the exact instants of tasks.md. T2 walks every row of the table: missing, malformed
 * and out of range, each asserting the boot state line, that the pilot pair is not eligible at an instant inside the
 * window, and that the OAuth gate gives no practice scope. T4 (unit half) evaluates one config against a mutable clock;
 * the per-call half over a live MCP connection is in tests/session-mcp-adapter.test.mjs.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  DAY,
  bootLine,
  parseDay,
  parseWebPracticeUsers,
  pilotBootLines,
  readPilotConfig,
} from "../server/academy/pilot-config.mjs";
import { allowsPracticeScopes, practiceFlagsFromEnv } from "../server/academy/practice-gate.mjs";

const USER = "pilot-user-1";
const CHATGPT = "https://chatgpt.com/oauth/client.json";
const CLAUDE = "https://claude.ai/oauth/academy-client-metadata";
const D = "2027-01-04";
const W = "2027-01-10";
const C = "2027-01-20";
const base = {
  ACADEMY_MCP_PILOT_START: D,
  ACADEMY_MCP_PILOT_WRITE_FROM: W,
  ACADEMY_MCP_PILOT_USER: USER,
  ACADEMY_MCP_PILOT_CLIENT: CHATGPT,
};
const at = (/** @type {string} */ iso) => new Date(iso);
/** Inside the window, after W, before C. */
const INSIDE = at("2027-01-12T12:00:00.000Z");

const without = (/** @type {Record<string, string | undefined>} */ env, /** @type {string} */ name) => {
  const copy = { ...env };
  delete copy[name];
  return copy;
};

// ---------------------------------------------------------------------------------------------------------- T1

describe("T1 window boundaries", () => {
  test("D = 2027-01-04: off just before, on from start(D), on at the last ms, off at start(D) + 30 days", () => {
    const cfg = readPilotConfig(base);
    const pair = { userId: USER, clientId: CHATGPT };
    assert.equal(cfg.isPilotPair(pair, at("2027-01-03T23:59:59.999Z")), false);
    assert.equal(cfg.isPilotPair(pair, at("2027-01-04T00:00:00.000Z")), true);
    assert.equal(cfg.isPilotPair(pair, at("2027-02-02T23:59:59.999Z")), true);
    assert.equal(cfg.isPilotPair(pair, at("2027-02-03T00:00:00.000Z")), false);
    assert.equal(cfg.inWindow(at("2027-02-03T00:00:00.000Z")), false);
    assert.equal(
      at("2027-02-03T00:00:00.000Z").getTime() - at("2027-01-04T00:00:00.000Z").getTime(),
      30 * DAY,
    );
  });

  test("W: writes closed until start(W) exclusive, open from it, closed again at the window end", () => {
    const cfg = readPilotConfig(base);
    assert.equal(cfg.writeOpen(at("2027-01-09T23:59:59.999Z")), false);
    assert.equal(cfg.writeOpen(at("2027-01-10T00:00:00.000Z")), true);
    assert.equal(cfg.writeOpen(at("2027-02-02T23:59:59.999Z")), true);
    assert.equal(cfg.writeOpen(at("2027-02-03T00:00:00.000Z")), false);
    assert.equal(readPilotConfig(without(base, "ACADEMY_MCP_PILOT_WRITE_FROM")).writeOpen(INSIDE), false);
  });

  test("C: ChatGPT for the whole window, Claude added from start(C) inclusive, both at once", () => {
    const both = readPilotConfig({
      ...base,
      ACADEMY_MCP_PILOT_CLAUDE_FROM: C,
      ACADEMY_MCP_PILOT_CLAUDE_CLIENT: CLAUDE,
    });
    const claudeOnly = readPilotConfig({
      ...base,
      ACADEMY_MCP_PILOT_CLAUDE_FROM: C,
      ACADEMY_MCP_PILOT_CLIENT: CLAUDE,
    });
    const before = at("2027-01-19T23:59:59.999Z");
    const from = at("2027-01-20T00:00:00.000Z");
    const last = at("2027-02-02T23:59:59.999Z");
    const end = at("2027-02-03T00:00:00.000Z");
    assert.deepEqual(both.allowedOrigins(before), ["https://chatgpt.com"]);
    assert.deepEqual(both.allowedOrigins(from), ["https://chatgpt.com", "https://claude.ai"]);
    // Amendment of 2026-12-12: ChatGPT stays the pilot's after C. Control: open only claude.ai from C.
    for (const now of [before, from, last]) {
      assert.equal(both.isPilotPair({ userId: USER, clientId: CHATGPT }, now), true, now.toISOString());
    }
    assert.equal(both.isPilotPair({ userId: USER, clientId: CLAUDE }, before), false);
    assert.equal(both.isPilotPair({ userId: USER, clientId: CLAUDE }, from), true);
    assert.equal(both.isPilotPair({ userId: USER, clientId: CLAUDE }, last), true);
    for (const id of [CHATGPT, CLAUDE])
      assert.equal(both.isPilotPair({ userId: USER, clientId: id }, end), false);
    // A claude.ai id in ACADEMY_MCP_PILOT_CLIENT is still only the pilot's from C, and ChatGPT is not configured then.
    assert.equal(claudeOnly.isPilotPair({ userId: USER, clientId: CLAUDE }, before), false);
    assert.equal(claudeOnly.isPilotPair({ userId: USER, clientId: CLAUDE }, from), true);
    assert.equal(claudeOnly.isPilotPair({ userId: USER, clientId: CHATGPT }, from), false);
    // Without C: ChatGPT for the whole window, and never claude.ai.
    const noC = readPilotConfig(base);
    assert.deepEqual(noC.allowedOrigins(last), ["https://chatgpt.com"]);
  });
});

// ---------------------------------------------------------------------------------------------------------- T2

const READ = "academy:practice.read";
const READ_WRITE = "academy:practice.read academy:practice.write";
/**
 * The practice-scope decision itself (allowsPracticeScopes of server/academy/practice-gate.mjs) for the pilot user:
 * true when the scopes may be granted. This is not the hook: the hook's request parsing and its four points run
 * against the real provider in tests/academy-mcp-auth-practice-gate.test.mjs.
 *
 * @param {{ pilot: ReturnType<typeof readPilotConfig>, flags?: { read: boolean, write: boolean }, now?: Date }} deps
 * @param {string} scope
 * @param {string} [client]
 */
const decide = ({ pilot, flags = { read: true, write: true }, now = INSIDE }, scope, client = CHATGPT) =>
  allowsPracticeScopes({ scopes: scope.split(" "), userId: USER, clientId: client }, { pilot, flags, now });

/**
 * Every value of one row that must turn the pilot off: invalid state, the boot line, no eligible request, no
 * practice scope.
 */
async function assertPilotOff(env, name, expectedState, client = env.ACADEMY_MCP_PILOT_CLIENT ?? CHATGPT) {
  const cfg = readPilotConfig(env);
  const label = `${name}=${JSON.stringify(env[name])}`;
  assert.equal(cfg.states[name], expectedState, label);
  assert.equal(cfg.valid, false, label);
  const lines = pilotBootLines(cfg);
  const line = lines.find((l) => l.startsWith(`[boot] ${name}: `));
  assert.ok(line, label);
  assert.match(
    line,
    new RegExp(`^\\[boot\\] ${name}: ${expectedState}( \\(unset or not synced\\))?$`),
    label,
  );
  for (const l of lines) {
    if (typeof env[name] === "string" && env[name].length >= 3)
      assert.equal(l.includes(env[name]), false, `boot lines never carry the value (${label})`);
  }
  for (const now of [INSIDE, at("2027-01-04T00:00:00.000Z"), at("2027-02-02T23:59:59.999Z")]) {
    assert.equal(cfg.isPilotPair({ userId: USER, clientId: client }, now), false, label);
    assert.equal(cfg.writeOpen(now), false, label);
  }
  assert.equal(decide({ pilot: cfg }, READ, client), false, label);
}

describe("T2 fail-closed parsing, one row at a time", () => {
  test("the valid base is on, and every line reads ok", () => {
    const cfg = readPilotConfig({ ...base, ACADEMY_MCP_PILOT_CLAUDE_FROM: C });
    assert.equal(cfg.valid, true);
    assert.deepEqual(pilotBootLines(cfg).sort(), [
      "[boot] ACADEMY_MCP_PILOT_CLAUDE_CLIENT: missing (unset or not synced)",
      "[boot] ACADEMY_MCP_PILOT_CLAUDE_FROM: ok",
      "[boot] ACADEMY_MCP_PILOT_CLIENT: ok",
      "[boot] ACADEMY_MCP_PILOT_START: ok",
      "[boot] ACADEMY_MCP_PILOT_USER: ok",
      "[boot] ACADEMY_MCP_PILOT_WRITE_FROM: ok",
    ]);
    assert.equal(cfg.isPilotPair({ userId: USER, clientId: CHATGPT }, INSIDE), true);
  });

  test("dates: only an exact YYYY-MM-DD that round-trips (no Date.parse, no trim)", () => {
    assert.equal(parseDay("2027-01-04"), Date.UTC(2027, 0, 4));
    for (const bad of [
      undefined,
      "",
      "2027-02-30",
      "2027-13-01",
      "2027-1-04",
      " 2027-01-04",
      "2027-01-04 ",
      "2027-01-04T00:00:00Z",
      "2027/01/04",
      "20270104",
      "Jan 4 2027",
    ]) {
      assert.equal(parseDay(bad), null, String(bad));
    }
  });

  test("ACADEMY_MCP_PILOT_START: missing, malformed or before 2026-12-09 is pilot off", async () => {
    const name = "ACADEMY_MCP_PILOT_START";
    await assertPilotOff(without(base, name), name, "missing");
    for (const bad of [
      "",
      "2027-02-30",
      " 2027-01-04",
      "2027-01-04 ",
      "2027-01-04T00:00:00Z",
      "2026-12-08",
      "*",
    ]) {
      // The W of the base is relative to D, so move it with D where D is otherwise valid.
      await assertPilotOff({ ...base, [name]: bad }, name, "invalid");
    }
    const earliest = readPilotConfig({
      ...base,
      [name]: "2026-12-09",
      ACADEMY_MCP_PILOT_WRITE_FROM: "2026-12-09",
    });
    assert.equal(earliest.states[name], "ok");
    assert.equal(earliest.valid, true);
  });

  test("ACADEMY_MCP_PILOT_WRITE_FROM: missing is writes off; out of [D, D+29] or malformed is pilot off", async () => {
    const name = "ACADEMY_MCP_PILOT_WRITE_FROM";
    const noW = readPilotConfig(without(base, name));
    assert.equal(noW.states[name], "missing");
    assert.equal(noW.valid, true);
    assert.equal(noW.isPilotPair({ userId: USER, clientId: CHATGPT }, INSIDE), true);
    assert.equal(noW.writeOpen(INSIDE), false);
    assert.ok(pilotBootLines(noW).includes("[boot] ACADEMY_MCP_PILOT_WRITE_FROM: missing"));
    assert.equal(decide({ pilot: noW }, READ_WRITE), false, "no W: no write scope");
    for (const bad of ["", "2027-01-03", "2027-02-03", "2027-02-30", " 2027-01-10", "2027-01-10T00:00:00Z"]) {
      await assertPilotOff({ ...base, [name]: bad }, name, "invalid");
    }
    for (const ok of [D, "2027-02-02"])
      assert.equal(readPilotConfig({ ...base, [name]: ok }).states[name], "ok", ok);
  });

  test("ACADEMY_MCP_PILOT_CLAUDE_FROM: missing is ChatGPT only; out of (D, D+29] or malformed is pilot off", async () => {
    const name = "ACADEMY_MCP_PILOT_CLAUDE_FROM";
    const noC = readPilotConfig(base);
    assert.equal(noC.states[name], "missing");
    assert.equal(noC.valid, true);
    for (const bad of ["", D, "2027-02-03", "2027-02-30", "2027-01-20 "]) {
      await assertPilotOff({ ...base, [name]: bad }, name, "invalid");
    }
    for (const ok of ["2027-01-05", "2027-02-02"])
      assert.equal(readPilotConfig({ ...base, [name]: ok }).states[name], "ok", ok);
  });

  test("ACADEMY_MCP_PILOT_USER: one id, no wildcard, no list, no whitespace, at most 128 characters", async () => {
    const name = "ACADEMY_MCP_PILOT_USER";
    await assertPilotOff(without(base, name), name, "missing");
    assert.ok(
      pilotBootLines(readPilotConfig(without(base, name))).includes(
        "[boot] ACADEMY_MCP_PILOT_USER: missing (unset or not synced)",
      ),
    );
    for (const bad of ["", "*", `${USER},other`, `${USER} `, ` ${USER}`, "a b", "a\tb", "x".repeat(129)]) {
      await assertPilotOff({ ...base, [name]: bad }, name, "invalid");
    }
    const longest = "x".repeat(128);
    assert.equal(
      readPilotConfig({ ...base, [name]: longest }).isPilotPair(
        { userId: longest, clientId: CHATGPT },
        INSIDE,
      ),
      true,
    );
  });

  test("ACADEMY_MCP_PILOT_CLIENT: one exact client id on chatgpt.com, or claude.ai with C", async () => {
    const name = "ACADEMY_MCP_PILOT_CLIENT";
    await assertPilotOff(without(base, name), name, "missing");
    for (const bad of [
      "",
      "*",
      "chatgpt",
      `${CHATGPT},${CLAUDE}`,
      "http://chatgpt.com/oauth/client.json",
      "https://user:pass@chatgpt.com/oauth/client.json",
      "https://chatgpt.com/oauth/other.json",
      "https://chatgpt.com/oauth/client.json?x=1",
      "https://chatgpt.com/oauth/client.json#f",
      ` ${CHATGPT}`,
      "https://chatgpt.com.evil.example/oauth/client.json",
      "https://grok.com/oauth/mcp-client.json",
      "academy-operator-client",
      CLAUDE, // C unset
    ]) {
      await assertPilotOff({ ...base, [name]: bad }, name, "invalid", bad === "" ? CHATGPT : bad);
    }
    const claude = readPilotConfig({ ...base, [name]: CLAUDE, ACADEMY_MCP_PILOT_CLAUDE_FROM: C });
    assert.equal(claude.states[name], "ok");
    assert.equal(
      claude.isPilotPair({ userId: USER, clientId: CLAUDE }, at("2027-01-21T00:00:00.000Z")),
      true,
    );
    // Exact compare: another client under the same origin is not the pilot's.
    const cfg = readPilotConfig(base);
    assert.equal(cfg.isPilotPair({ userId: USER, clientId: `${CHATGPT}/` }, INSIDE), false);
    assert.equal(
      cfg.isPilotPair({ userId: USER, clientId: "https://chatgpt.com/oauth/x.json" }, INSIDE),
      false,
    );
    assert.equal(cfg.isPilotPair({ userId: "someone-else", clientId: CHATGPT }, INSIDE), false);
    assert.equal(cfg.isPilotPair({ userId: undefined, clientId: CHATGPT }, INSIDE), false);
    assert.equal(cfg.isPilotPair({ userId: USER, clientId: undefined }, INSIDE), false);
  });

  test("ACADEMY_MCP_PILOT_CLAUDE_CLIENT: optional; when set, one exact claude.ai client id, and C must be set", async () => {
    const name = "ACADEMY_MCP_PILOT_CLAUDE_CLIENT";
    const withC = { ...base, ACADEMY_MCP_PILOT_CLAUDE_FROM: C };
    const none = readPilotConfig(withC);
    assert.equal(none.states[name], "missing");
    assert.equal(none.valid, true);
    assert.equal(none.isPilotPair({ userId: USER, clientId: CLAUDE }, at("2027-01-21T00:00:00.000Z")), false);
    for (const bad of [
      "",
      "*",
      CHATGPT,
      `${CLAUDE},${CLAUDE}`,
      ` ${CLAUDE}`,
      "http://claude.ai/oauth/academy-client-metadata",
      "https://claude.ai/oauth/academy-client-metadata?x=1",
      "https://claude.ai.evil.example/oauth/academy-client-metadata",
    ]) {
      await assertPilotOff({ ...withC, [name]: bad }, name, "invalid", CHATGPT);
    }
    // Set without C: invalid (it could never be allowed), and the whole pilot is off, ChatGPT included.
    await assertPilotOff({ ...base, [name]: CLAUDE }, name, "invalid", CHATGPT);
    const both = readPilotConfig({ ...withC, [name]: CLAUDE });
    assert.equal(both.states[name], "ok");
    // A boot line is the name and the state only: no value can hide in it.
    for (const l of pilotBootLines(both)) assert.match(l, /^\[boot\] [A-Z_]+: [a-z() ]+$/);
    // Exact compare on the second id too.
    const after = at("2027-01-21T00:00:00.000Z");
    assert.equal(
      both.isPilotPair({ userId: USER, clientId: "https://claude.ai/oauth/other-client-metadata" }, after),
      false,
    );
    assert.equal(both.isPilotPair({ userId: "someone-else", clientId: CLAUDE }, after), false);
    // The OAuth decision follows: practice scopes for either client after C, for Claude not before it.
    assert.equal(decide({ pilot: both, now: after }, READ_WRITE, CLAUDE), true);
    assert.equal(decide({ pilot: both, now: after }, READ_WRITE, CHATGPT), true);
    assert.equal(decide({ pilot: both, now: INSIDE }, READ, CLAUDE), false);
  });

  test("nothing set at all: every line missing, no one eligible, no practice scope", async () => {
    const cfg = readPilotConfig({});
    assert.equal(cfg.valid, false);
    assert.deepEqual(pilotBootLines(cfg).sort(), [
      "[boot] ACADEMY_MCP_PILOT_CLAUDE_CLIENT: missing (unset or not synced)",
      "[boot] ACADEMY_MCP_PILOT_CLAUDE_FROM: missing",
      "[boot] ACADEMY_MCP_PILOT_CLIENT: missing (unset or not synced)",
      "[boot] ACADEMY_MCP_PILOT_START: missing",
      "[boot] ACADEMY_MCP_PILOT_USER: missing (unset or not synced)",
      "[boot] ACADEMY_MCP_PILOT_WRITE_FROM: missing",
    ]);
    assert.equal(decide({ pilot: readPilotConfig({}) }, READ), false);
  });

  test("the flags: without the read flag no practice scope, without the write flag no write scope", async () => {
    const pilot = readPilotConfig(base);
    assert.equal(decide({ pilot, flags: { read: true, write: true } }, READ), true);
    assert.equal(decide({ pilot, flags: { read: true, write: true } }, READ_WRITE), true);
    assert.equal(decide({ pilot, flags: { read: false, write: true } }, READ), false);
    assert.equal(decide({ pilot, flags: { read: true, write: false } }, READ_WRITE), false);
  });

  test("W and C with no valid D: judged on their form alone, so the boot line blames D", async () => {
    for (const badD of [undefined, "", "2027-02-30", "2026-12-08"]) {
      const env = { ...base, ACADEMY_MCP_PILOT_CLAUDE_FROM: C };
      if (badD === undefined) delete env.ACADEMY_MCP_PILOT_START;
      else env.ACADEMY_MCP_PILOT_START = badD;
      const cfg = readPilotConfig(env);
      const label = `D=${JSON.stringify(badD)}`;
      assert.equal(cfg.states.ACADEMY_MCP_PILOT_START, badD === undefined ? "missing" : "invalid", label);
      assert.equal(cfg.states.ACADEMY_MCP_PILOT_WRITE_FROM, "ok", label);
      assert.equal(cfg.states.ACADEMY_MCP_PILOT_CLAUDE_FROM, "ok", label);
      // Still off: D alone keeps the pilot off.
      assert.equal(cfg.valid, false, label);
      assert.equal(cfg.isPilotPair({ userId: USER, clientId: CHATGPT }, INSIDE), false, label);
      assert.equal(cfg.writeOpen(INSIDE), false, label);
      assert.equal(decide({ pilot: cfg }, READ), false, label);
      // A malformed W or C is still invalid without D.
      const bad = readPilotConfig({
        ...env,
        ACADEMY_MCP_PILOT_WRITE_FROM: "2027-02-30",
        ACADEMY_MCP_PILOT_CLAUDE_FROM: " 2027-01-20",
      });
      assert.equal(bad.states.ACADEMY_MCP_PILOT_WRITE_FROM, "invalid", label);
      assert.equal(bad.states.ACADEMY_MCP_PILOT_CLAUDE_FROM, "invalid", label);
    }
  });

  test("the flags from the environment: each switch only as exactly `on`, READ only with its mounts", async () => {
    const on = {
      ACADEMY_MCP_AUTH: "on",
      ACADEMY_PRACTICE_SCOPES: "on",
      ACADEMY_SESSIONS: "on",
      ACADEMY_MCP_SESSION_READ: "on",
      ACADEMY_MCP_SESSION_WRITE: "on",
    };
    assert.deepEqual(practiceFlagsFromEnv(on, "loaded"), { read: true, write: true });
    // R26: the read phase needs the question list `loaded`; a list that is missing or invalid, or no state at all,
    // leaves both phases off whatever the switches say.
    for (const state of ["missing", "invalid", undefined]) {
      assert.deepEqual(
        practiceFlagsFromEnv(on, /** @type {any} */ (state)),
        { read: false, write: false },
        String(state),
      );
    }
    const pilot = readPilotConfig(base);
    const judge = (/** @type {Record<string, string | undefined>} */ flagEnv, /** @type {string} */ scope) =>
      decide({ pilot, flags: practiceFlagsFromEnv(flagEnv, "loaded") }, scope);
    assert.equal(judge(on, READ), true);
    assert.equal(judge(on, READ_WRITE), true);
    const notOn = [undefined, "", "ON", "On", " on", "on ", "true", "1", "yes"];
    /** @type {[string, string | undefined, "read" | "write"][]} */
    const rows = [
      ...notOn.map(
        (v) => /** @type {[string, string | undefined, "read"]} */ (["ACADEMY_MCP_SESSION_READ", v, "read"]),
      ),
      ...notOn.map(
        (v) => /** @type {[string, string | undefined, "read"]} */ (["ACADEMY_SESSIONS", v, "read"]),
      ),
      ...notOn.map(
        (v) => /** @type {[string, string | undefined, "read"]} */ (["ACADEMY_MCP_AUTH", v, "read"]),
      ),
      ...notOn.map(
        (v) => /** @type {[string, string | undefined, "read"]} */ (["ACADEMY_PRACTICE_SCOPES", v, "read"]),
      ),
      ...notOn.map(
        (v) =>
          /** @type {[string, string | undefined, "write"]} */ (["ACADEMY_MCP_SESSION_WRITE", v, "write"]),
      ),
    ];
    for (const [name, value, refuses] of rows) {
      const env = { ...on, [name]: value };
      if (value === undefined) delete env[name];
      const label = `${name}=${JSON.stringify(value)}`;
      const flags = practiceFlagsFromEnv(env, "loaded");
      if (refuses === "read") {
        assert.deepEqual(flags, { read: false, write: false }, label);
        assert.equal(judge(env, READ), false, label);
      } else {
        assert.deepEqual(flags, { read: true, write: false }, label);
        assert.equal(judge(env, READ), true, label);
      }
      assert.equal(judge(env, READ_WRITE), false, label);
    }
  });

  test("ACADEMY_WEB_PRACTICE_SESSIONS_USERS: the whole list or no one", () => {
    assert.deepEqual(parseWebPracticeUsers(undefined), { state: "missing", users: new Set() });
    assert.deepEqual([...parseWebPracticeUsers("a").users], ["a"]);
    const two = parseWebPracticeUsers("a,b");
    assert.equal(two.state, "ok");
    assert.deepEqual([...two.users].sort(), ["a", "b"]);
    for (const bad of [
      "",
      "*",
      "a,*",
      "a,,b",
      ",a",
      "a,",
      " a",
      "a ,b",
      "a, b",
      "a b",
      "x".repeat(129),
      "a,github:b c",
    ]) {
      const r = parseWebPracticeUsers(bad);
      assert.equal(r.state, "invalid", JSON.stringify(bad));
      assert.equal(r.users.size, 0, JSON.stringify(bad));
      assert.equal(
        bootLine("ACADEMY_WEB_PRACTICE_SESSIONS_USERS", r.state),
        "[boot] ACADEMY_WEB_PRACTICE_SESSIONS_USERS: invalid",
        JSON.stringify(bad),
      );
    }
    // The line for each state this parser yields. Writing it at boot is server/app.mjs's job (PR-D), which asserts
    // the logged lines in tests/web-practice-pilot.test.mjs.
    assert.equal(
      bootLine("ACADEMY_WEB_PRACTICE_SESSIONS_USERS", parseWebPracticeUsers(undefined).state),
      "[boot] ACADEMY_WEB_PRACTICE_SESSIONS_USERS: missing (unset or not synced)",
    );
    assert.equal(
      bootLine("ACADEMY_WEB_PRACTICE_SESSIONS_USERS", two.state),
      "[boot] ACADEMY_WEB_PRACTICE_SESSIONS_USERS: ok",
    );
  });
});

// ---------------------------------------------------------------------------------------------------------- T4

describe("T4 per-call evaluation", () => {
  test("one config, one mutable clock: each call reads the clock it is given, nothing is fixed at boot", async () => {
    let clock = at("2027-01-03T23:59:59.999Z");
    const cfg = readPilotConfig({ ...base, ACADEMY_MCP_PILOT_CLAUDE_FROM: C });
    const ask = () => decide({ pilot: cfg, now: clock }, READ);
    assert.equal(ask(), false, "before D");
    clock = at("2027-01-04T00:00:00.000Z");
    assert.equal(ask(), true, "from D");
    clock = at("2027-01-20T00:00:00.000Z");
    assert.equal(ask(), true, "from C ChatGPT stays allowed (Claude is added, not swapped in)");
    clock = at("2027-02-03T00:00:00.000Z");
    assert.equal(ask(), false, "at the window end");
  });
});

// ---------------------------------------------------------------------------------------------- practice open to all

describe("ACADEMY_MCP_PRACTICE_OPEN: practice from chat for every account", () => {
  const OPEN = { ACADEMY_MCP_PRACTICE_OPEN: "on" };
  const LONG_AFTER = at("2028-03-01T12:00:00.000Z");

  // Control: drop the open branch of readPilotConfig; with no pilot value every row below is refused.
  test("any account on a trusted ChatGPT, Claude, Cursor or Grok client, at any instant, with writes, and no pilot value", () => {
    const cfg = readPilotConfig(OPEN);
    assert.equal(cfg.open, true);
    assert.equal(cfg.valid, true);
    for (const now of [at("2026-01-01T00:00:00.000Z"), INSIDE, LONG_AFTER]) {
      assert.equal(cfg.inWindow(now), true);
      assert.equal(cfg.writeOpen(now), true);
      for (const clientId of [
        CHATGPT,
        CLAUDE,
        "https://chatgpt.com/oauth/codex/client.json",
        "https://cursor.com/oauth/mcp-client.json",
        "https://grok.com/oauth/mcp-client.json",
        "openai-platform-review",
      ]) {
        assert.equal(cfg.isPilotPair({ userId: "any-account", clientId }, now), true, clientId);
      }
    }
    assert.equal(
      allowsPracticeScopes(
        {
          scopes: ["academy:practice.read", "academy:practice.write"],
          userId: "any-account",
          clientId: CLAUDE,
        },
        { pilot: cfg, flags: { read: true, write: true }, now: LONG_AFTER },
      ),
      true,
    );
  });

  test("no account, an empty id, or a client CIMD would not trust is never eligible", () => {
    const cfg = readPilotConfig(OPEN);
    /** @type {Array<[string, any]>} */
    const rows = [
      ["no user", { clientId: CHATGPT }],
      ["an empty user", { userId: "", clientId: CHATGPT }],
      ["no client", { userId: "u" }],
      ["a query on the client id", { userId: "u", clientId: `${CHATGPT}?x` }],
      ["another vendor", { userId: "u", clientId: "https://cursor.com/oauth/client.json" }],
      ["a self-registered client", { userId: "u", clientId: "dcr-client-1" }],
      ["a query on the Cursor id", { userId: "u", clientId: "https://cursor.com/oauth/mcp-client.json?x" }],
      [
        "the Grok path on another host",
        { userId: "u", clientId: "https://grok.com.evil.example/oauth/mcp-client.json" },
      ],
      ["another trusted vendor", { userId: "u", clientId: "https://vscode.dev/oauth/client-metadata.json" }],
    ];
    for (const [label, who] of rows) {
      assert.equal(cfg.isPilotPair(who, INSIDE), false, label);
    }
  });

  test("only the exact value `on` opens it; any other value is invalid and leaves the pilot rules", () => {
    for (const raw of ["ON", " on", "on ", "true", "1", ""]) {
      const cfg = readPilotConfig({ ...base, ACADEMY_MCP_PRACTICE_OPEN: raw });
      assert.equal(cfg.open, false, JSON.stringify(raw));
      assert.equal(cfg.states.ACADEMY_MCP_PRACTICE_OPEN, "invalid");
      assert.equal(cfg.isPilotPair({ userId: "another", clientId: CHATGPT }, INSIDE), false);
      // The open-only clients get nothing without the flag, the pilot user included.
      assert.equal(
        cfg.isPilotPair({ userId: USER, clientId: "https://cursor.com/oauth/mcp-client.json" }, INSIDE),
        false,
      );
      assert.equal(
        cfg.isPilotPair({ userId: USER, clientId: CHATGPT }, INSIDE),
        true,
        "the pilot still works",
      );
    }
    assert.equal(readPilotConfig(base).states.ACADEMY_MCP_PRACTICE_OPEN, undefined, "unset: no boot line");
    assert.ok(pilotBootLines(readPilotConfig(OPEN)).includes("[boot] ACADEMY_MCP_PRACTICE_OPEN: ok"));
  });
});
