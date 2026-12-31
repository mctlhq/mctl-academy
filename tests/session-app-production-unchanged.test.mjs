import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { loadAcademyCatalog } from "../server/academy/catalog.mjs";
import { mountAcademyMcp } from "../server/academy/mcp.mjs";
import { mountPersonalMcp } from "../server/academy/mcp-me.mjs";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { ERAS } from "./session-app/eras.mjs";

// T0 (production side) and T1 of issue #708, slice A5a: the session view and its harness live under
// tests/, and production is the same with or without them. No database.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = "http://localhost:8080";
const catalog = loadAcademyCatalog(writeGeneratedFixture());
const SESSION_TOOLS = [
  "academy_get_session",
  "academy_session_results",
  "academy_start_session",
  "academy_submit_answer",
  "academy_finish_session",
];
const BEARER = "good-alice-bearer";
/** What only the A8a mock harness (tests/session-app/mock-harness.mjs) says: the mock additions to the write schemas. */
const MOCK_ONLY = ["unflag", "mock_exam", "mock_unavailable", "ui://academy/session/2.0.0", "serverNow"];
// REVISIT when A8 PR1 lands: a legitimate production MCP mock READ will emit `serverNow`, so that word then has to
// leave MOCK_ONLY (the write tools and the other words stay unreachable) or this check goes red on a correct change.
// The session tools of the harness are exactly the A5 session tools; the six names are the test-only write surface.
const MOCK_TOOLS = SESSION_TOOLS;

function production({ dashboard = false, apps = false } = {}) {
  const app = new Hono();
  mountPersonalMcp(app, {
    config: /** @type {any} */ ({ publicBaseUrl: ORIGIN, resource: `${ORIGIN}/mcp/me` }),
    verifier: {
      verify: async (token) =>
        token === BEARER
          ? {
              ok: true,
              rowId: "row-alice",
              authInfo: { token: "redacted", clientId: "c", scopes: [], extra: { userId: "alice" } },
            }
          : { ok: false, status: 401, error: "invalid_token" },
    },
    asServerMetadata: async () => ({}),
    catalog,
    getUserLatestAttemptsIn: async (_userId, ids) => [
      { questionId: ids[0], correct: true, attemptedAt: new Date("2026-12-01T00:00:00Z") },
    ],
    dashboard,
  });
  mountAcademyMcp(app, () => catalog, { ACADEMY_MCP: "on", ...(apps ? { ACADEMY_MCP_APPS: "on" } : {}) });
  return app;
}

/** Everything a client can read from one endpoint, as the bytes the wire would carry. */
async function transcript(app, era, path, bearer) {
  const client = await ERAS[era](app, `${ORIGIN}${path}`, bearer);
  const out = {};
  const tools = (await client.listTools()).tools;
  out.tools = tools;
  const listed = client.getServerCapabilities()?.resources ? (await client.listResources()).resources : [];
  out.resources = listed;
  out.reads = [];
  for (const r of listed) out.reads.push(await client.readResource({ uri: r.uri }));
  out.calls = [];
  const names = tools.map((t) => t.name);
  const args = {
    academy_catalog: {},
    academy_course: { courseId: "course-one" },
    academy_get_progress: { courseId: "course-one" },
  };
  for (const name of names) out.calls.push(await client.callTool({ name, arguments: args[name] ?? {} }));
  out.capabilities = client.getServerCapabilities();
  await client.close();
  return JSON.stringify(out);
}

/** @type {Array<[string, string, string | undefined, { dashboard?: boolean, apps?: boolean }]>} */
const CASES = [
  ["anonymous /mcp", "/mcp", undefined, {}],
  ["anonymous /mcp, apps on", "/mcp", undefined, { apps: true }],
  ["personal /mcp/me", "/mcp/me", BEARER, {}],
  ["personal /mcp/me, dashboard on", "/mcp/me", BEARER, { dashboard: true }],
];

describe("T1: production is byte-identical before and after the harness exists and runs", () => {
  for (const era of /** @type {const} */ (["legacy", "modern"])) {
    for (const [name, path, bearer, flags] of CASES) {
      test(`${name}, ${era} era`, async () => {
        const before = await transcript(production(flags), era, path, bearer);
        const { createSessionHarness, registerSessionHarness } =
          await import("./session-app/session-harness.mjs");
        // Build and serve the harness over a stub service: nothing of it may reach the production app.
        const stub = new Proxy({}, { get: () => async () => ({ snapshot: {} }) });
        const harness = createSessionHarness({
          service: /** @type {any} */ (stub),
          bank: { getCourse: () => undefined },
        });
        const talk = await ERAS[era](harness.app, harness.url, "harness-someone");
        assert.equal((await talk.listTools()).tools.length, SESSION_TOOLS.length);
        await talk.close();
        assert.equal(typeof registerSessionHarness, "function");
        const after = await transcript(production(flags), era, path, bearer);
        assert.equal(after, before);
        const parsed = JSON.parse(after);
        const exposed = parsed.tools.map((t) => t.name);
        for (const tool of SESSION_TOOLS)
          assert.ok(!exposed.includes(tool), `${tool} is not a production tool`);
        assert.ok(!parsed.resources.some((r) => r.uri.startsWith("ui://academy/session")));
        assert.ok(!/ai\.mctl\.academy\/answerable/.test(after), "no production result carries the flag");
        // A8a task 4: the mock additions to the write schemas (modes, actions) exist only in the harness.
        for (const word of MOCK_ONLY)
          assert.ok(!after.includes(word), `${word} is not in a production transcript`);
      });
    }
  }

  test("a production tools/call of a session tool is refused as unknown", async () => {
    const client = await ERAS.legacy(production(), `${ORIGIN}/mcp/me`, BEARER);
    for (const name of SESSION_TOOLS) {
      const res = await client
        .callTool({ name, arguments: {} })
        .catch((e) => ({ isError: true, thrown: String(e) }));
      assert.equal(res.isError, true, name);
      assert.ok(!JSON.stringify(res).includes('"snapshot"'), name);
    }
    // No view version is a production resource (A8a adds 2.0.0 under tests/ only).
    for (const version of [
      "1.0.0",
      "1.1.0",
      "1.2.0",
      "1.3.0",
      "1.4.0",
      "1.5.0",
      "1.6.0",
      "1.7.0",
      "1.8.0",
      "1.9.0",
      "1.10.0",
      "2.0.0",
    ])
      await assert.rejects(client.readResource({ uri: `ui://academy/session/${version}` }), version);
    await client.close();
  });
});

describe("T1 (A8a task 4): the test-only mock write tools are unreachable from production", () => {
  /** A production-shaped mount whose tools come from `register` (the existing `registerTools` test seam). */
  function mountedWith(register) {
    const app = new Hono();
    mountPersonalMcp(app, {
      config: /** @type {any} */ ({ publicBaseUrl: ORIGIN, resource: `${ORIGIN}/mcp/me` }),
      verifier: {
        verify: async (token) =>
          token === BEARER
            ? {
                ok: true,
                rowId: "row-alice",
                authInfo: { token: "redacted", clientId: "c", scopes: [], extra: { userId: "alice" } },
              }
            : { ok: false, status: 401, error: "invalid_token" },
      },
      asServerMetadata: async () => ({}),
      registerTools: register,
    });
    return app;
  }

  for (const era of /** @type {const} */ (["legacy", "modern"])) {
    test(`${era} era: the mock tools are listed only by the harness, and a probe that sees them when mounted proves the check can fail`, async () => {
      const { registerMockHarness, controllableClock, createMockHarness } =
        await import("./session-app/mock-harness.mjs");
      const stub = new Proxy({}, { get: () => async () => ({ snapshot: {} }) });
      const deps = {
        service: /** @type {any} */ (stub),
        pool: /** @type {any} */ ({ query: async () => ({ rows: [] }), connect: async () => ({}) }),
        bank: { getCourse: () => undefined },
        clock: controllableClock(),
      };
      // The harness, mounted on its own router, lists the mock tools and their additions.
      const harness = createMockHarness(deps);
      const talk = await ERAS[era](harness.app, harness.url, "harness-someone");
      const harnessTools = (await talk.listTools()).tools;
      await talk.close();
      assert.ok(JSON.stringify(harnessTools).includes("unflag"));
      assert.ok(JSON.stringify(harnessTools).includes("mock_exam"));

      // The same mount seam with the harness registered: the probe sees every mock word (the detector can fail).
      const poisoned = await transcript(
        mountedWith((server) => registerMockHarness(server, { ...deps, calls: [] })),
        era,
        "/mcp/me",
        BEARER,
      );
      for (const word of ["unflag", "mock_exam"])
        assert.ok(poisoned.includes(word), `the probe sees ${word}`);
      for (const tool of SESSION_TOOLS) assert.ok(poisoned.includes(tool), `the probe sees ${tool}`);

      // The production mount, with the harness built and served above: none of those words, no session tool.
      const clean = await transcript(production({}), era, "/mcp/me", BEARER);
      for (const word of MOCK_ONLY) assert.ok(!clean.includes(word), `${word} is not in production`);
      for (const tool of MOCK_TOOLS) {
        assert.ok(!JSON.parse(clean).tools.some((t) => t.name === tool), `${tool} is not a production tool`);
      }
    });
  }
});

/** Every file under `dir` with one of the given extensions, skipping node_modules and generated output. */
function filesUnder(dir, exts = [".mjs", ".js", ".ts", ".json", ".html"]) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "generated") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...filesUnder(path, exts));
    else if (exts.some((e) => name.endsWith(e))) out.push(path);
  }
  return out;
}

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"']+)["']/g;

/** The relative modules a file imports, resolved to files, statically or dynamically. */
function importsOf(file) {
  const text = readFileSync(file, "utf8");
  const out = [];
  for (const m of text.matchAll(SPECIFIER)) {
    if (!m[1].startsWith(".")) continue;
    const target = resolve(dirname(file), m[1]);
    for (const candidate of [target, `${target}.mjs`, `${target}.js`, join(target, "index.mjs")]) {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        out.push(candidate);
        break;
      }
    }
  }
  return out;
}

describe("T1: production code cannot reach the harness", () => {
  const harnessDir = join(ROOT, "tests") + sep;

  test("nothing the server, the app or the entry point imports lives under tests/", () => {
    const seen = new Set();
    const stack = [join(ROOT, "server", "index.mjs"), join(ROOT, "server", "app.mjs")];
    while (stack.length) {
      const file = /** @type {string} */ (stack.pop());
      if (seen.has(file)) continue;
      seen.add(file);
      for (const dep of importsOf(file)) {
        assert.ok(!dep.startsWith(harnessDir), `${relative(ROOT, file)} imports ${relative(ROOT, dep)}`);
        stack.push(dep);
      }
    }
    assert.ok(seen.size > 30, "the walk found the application");
  });

  // Issue #746: the read tools and the view (PR3) and the write tools (PR5) are production code now, in these files
  // only. Everything else of the old rule stands: no harness, no mock stand-in, no browser-run script anywhere in the
  // server. The write tools are named and registered by one module, WRITE_PHASE_FILE, which the read-phase modules
  // reach only in the write phase (ACADEMY_MCP_SESSION_WRITE `on` and W reached, below); besides it only the view
  // document names them, because it calls them.
  const READ_PHASE_FILES = new Set([
    "server/academy/session/mcp-tools.mjs",
    "server/academy/session/mcp-practice.mjs",
    "server/academy/session/session-widget.mjs",
    "server/academy/session/session-widget.html",
  ]);
  const VIEW_DOCUMENT = "server/academy/session/session-widget.html";
  const WRITE_PHASE_FILE = "server/academy/session/mcp-write-tools.mjs";
  const READ_TOOLS = ["academy_get_session", "academy_session_results"];
  const WRITE_TOOLS = SESSION_TOOLS.filter((t) => !READ_TOOLS.includes(t));
  const READ_PHASE_NAMES = [
    "academy_get_session",
    "academy_session_results",
    "ui://academy/session",
    "session-widget",
  ];

  test("no file of server/, shared/ or migrations/ names the harness or a mock stand-in, and only the write-phase module and the view name a write tool", () => {
    const names = [
      ...SESSION_TOOLS.filter((t) => !READ_PHASE_NAMES.includes(t)),
      "session-app",
      "session-harness",
      "mock-memory",
      "mock-harness",
      "mock-db",
      "appbridge-run",
    ];
    const hits = [];
    for (const dir of ["server", "shared", "migrations"]) {
      for (const file of filesUnder(join(ROOT, dir))) {
        const text = readFileSync(file, "utf8");
        const rel = relative(ROOT, file).split(sep).join("/");
        // Only the view document (it calls the write tools by name, inert until a server registers them) and the
        // write-phase module may name them. The read-phase modules may say where the tested copy of the view lives
        // (session-app), nothing more.
        const view = rel === VIEW_DOCUMENT || rel === WRITE_PHASE_FILE;
        const own = READ_PHASE_FILES.has(rel);
        for (const name of names) {
          if (view && name.startsWith("academy_")) continue;
          if (own && name === "session-app") continue;
          if (text.includes(name)) hits.push(`${rel}: ${name}`);
        }
      }
    }
    assert.deepEqual(hits, []);
  });

  test("the read-phase modules register no write tool, and name none", () => {
    assert.deepEqual(WRITE_TOOLS, [
      "academy_start_session",
      "academy_submit_answer",
      "academy_finish_session",
    ]);
    const hits = [];
    for (const rel of READ_PHASE_FILES) {
      if (rel === VIEW_DOCUMENT) continue;
      const text = readFileSync(join(ROOT, rel), "utf8");
      for (const name of WRITE_TOOLS) if (text.includes(name)) hits.push(`${rel}: ${name}`);
      for (const m of text.matchAll(/registerTool\(\s*"([^"]+)"/g)) {
        if (!READ_TOOLS.includes(m[1])) hits.push(`${rel}: registers ${m[1]}`);
      }
    }
    assert.deepEqual(hits, []);
    // The write-phase module registers exactly the three, each by a string literal.
    const writes = readFileSync(join(ROOT, WRITE_PHASE_FILE), "utf8");
    assert.deepEqual(
      [...writes.matchAll(/registerTool\(\s*(\S+?),/g)].map((m) => m[1]),
      WRITE_TOOLS.map((t) => `"${t}"`),
    );
    // The check can fail: the view document names every write tool, and the read-phase module registers by name.
    const view = readFileSync(join(ROOT, VIEW_DOCUMENT), "utf8");
    for (const name of WRITE_TOOLS) assert.ok(view.includes(name), `the probe sees ${name} in the view`);
    const tools = readFileSync(join(ROOT, "server/academy/session/mcp-tools.mjs"), "utf8");
    const registered = [...tools.matchAll(/registerTool\(\s*"([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(registered, READ_TOOLS, "the probe sees each registration");
    // A registration whose name is not a double-quoted literal would slip past the scan above: none may exist.
    for (const rel of READ_PHASE_FILES) {
      if (rel === VIEW_DOCUMENT) continue;
      const text = readFileSync(join(ROOT, rel), "utf8");
      for (const m of text.matchAll(/registerTool\(\s*(\S)/g)) {
        assert.equal(m[1], '"', `${rel}: every registerTool( names its tool as a string literal`);
      }
    }
  });

  // The same rule at run time, whatever the source spells: what the read phase registers on a server is exactly the
  // two read tools and the view, and the write tools come only with both the write dependencies (WRITE on) and the
  // write phase of the request. Controls: register one more tool (a write tool) in createPracticeMcp().register
  // unconditionally; drop either half of its condition.
  test("at run time the read phase registers exactly the two read tools and the view, the write phase the three more", async () => {
    const { createPracticeMcp } = await import("../server/academy/session/mcp-tools.mjs");
    const { SESSION_APP_URI } = await import("../server/academy/session/session-widget.mjs");
    /** What `register` puts on a server. @param {any} [write] the write dependencies @param {any} [options] */
    const registered = (write, options) => {
      const practice = createPracticeMcp({
        runtime: () => undefined,
        pilot: /** @type {any} */ ({ isPilotPair: () => false, writeOpen: () => true }),
        allowlist: { state: "missing", course: "x", entries: new Map() },
        consentRows: async () => [],
        gate: () => {},
        outdated: () => false,
        log: () => {},
        ...(write ? { write } : {}),
      });
      /** @type {string[]} */
      const tools = [];
      /** @type {string[]} */
      const resources = [];
      practice.register(
        /** @type {any} */ ({
          registerTool: (/** @type {string} */ name) => tools.push(name),
          registerResource: (/** @type {string} */ _name, /** @type {string} */ uri) => resources.push(uri),
          tool: (/** @type {string} */ name) => tools.push(name),
          resource: (/** @type {string} */ _name, /** @type {string} */ uri) => resources.push(uri),
        }),
        options,
      );
      assert.deepEqual(resources, [SESSION_APP_URI]);
      // A request that is not the pilot pair is never in the write phase, whatever the dates say.
      assert.equal(practice.writes({ clientId: "c", extra: { userId: "u" } }), false);
      return tools;
    };
    const write = { authorize: () => async () => {}, receipts: {}, bankFor: () => undefined };
    assert.deepEqual(registered(), READ_TOOLS);
    assert.deepEqual(registered(undefined, { writes: true }), READ_TOOLS, "WRITE off");
    assert.deepEqual(registered(write), READ_TOOLS, "WRITE on, the request not in the write phase");
    assert.deepEqual(registered(write, { writes: false }), READ_TOOLS);
    assert.deepEqual(registered(write, { writes: true }), [...READ_TOOLS, ...WRITE_TOOLS]);
  });

  test("the read tools and the view are named only by the read-phase files", () => {
    const hits = [];
    for (const file of filesUnder(join(ROOT, "server"))) {
      const rel = relative(ROOT, file).split(sep).join("/");
      if (READ_PHASE_FILES.has(rel)) continue;
      const text = readFileSync(file, "utf8");
      for (const name of READ_PHASE_NAMES) if (text.includes(name)) hits.push(`${rel}: ${name}`);
    }
    assert.deepEqual(hits, []);
  });

  test("no script imports the harness (the bench of the harness lives beside it)", () => {
    const hits = [];
    for (const file of filesUnder(join(ROOT, "scripts"), [".mjs"])) {
      if (importsOf(file).some((dep) => dep.includes(`${sep}session-app${sep}`)))
        hits.push(relative(ROOT, file));
    }
    assert.deepEqual(hits, []);
  });

  test("the check can fail: a file that imports the harness is found", () => {
    const sample = `import { x } from "../../tests/session-app/session-harness.mjs";\nconst y = await import("./a.mjs");`;
    const found = [...sample.matchAll(SPECIFIER)].map((m) => m[1]);
    assert.deepEqual(found, ["../../tests/session-app/session-harness.mjs", "./a.mjs"]);
  });

  test("the image does not copy tests/", () => {
    const docker = readFileSync(join(ROOT, "Dockerfile"), "utf8");
    assert.ok(!/COPY[^\n]*tests/.test(docker), "the Dockerfile copies no tests/");
  });
});
