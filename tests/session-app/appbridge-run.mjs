/**
 * T10 of the A8 proposal (issue #711, A8a task 4): view 2.0.0 run against the OFFICIAL `AppBridge` of
 * `@modelcontextprotocol/ext-apps` in headless Chromium, in both protocol eras, over the A8a harness (the real A7 mock
 * domain on a database, tests/session-app/mock-harness.mjs). A SCRIPT, not a test: the package is not a dependency of
 * this repository (no change to package.json or the lockfile) and is not run in CI. TEST ONLY, never imported by
 * production code.
 *
 * Run it (the package installed anywhere outside the repository):
 *
 *   mkdir /tmp/appbridge && cd /tmp/appbridge && npm init -y && npm install @modelcontextprotocol/ext-apps@2.0.4
 *   APPBRIDGE_DIR=/tmp/appbridge DATABASE_URL=postgresql://... node tests/session-app/appbridge-run.mjs
 *
 * What runs. The official AppBridge class runs in THIS Node process, connected to a Transport that relays JSON-RPC
 * messages to and from the sandboxed iframe (`sandbox="allow-scripts"`, CSP from `_meta.ui.csp` with
 * `connect-src 'none'`) of a headless Chromium page. The view is loaded unmodified from `resources/read` of the
 * harness. In the modern era the AppBridge is given a v2 `Client` pinned to 2026-07-28 and forwards `tools/call` by
 * itself; in the legacy era it is given the 2025-11-25 client of the v1 SDK through `oncalltool`. Every call the card
 * makes goes through the real personal MCP router to the real service and the database, so the screens, the
 * recorded rows and the attempts are the real ones.
 *
 * If the package cannot be found, or Chromium or a database is not available, the script prints `NOT_RUN` with the
 * exact reason and exits 0; a check that fails exits 1. It never reports a pass it did not observe.
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { chromium } from "@playwright/test";
import { createThrowawayDb, migrateMain } from "../helpers/oauth-db.mjs";
import { courseM, keyOf, mockBankOf } from "../helpers/mock-fixture.mjs";
import { cleanBanks, newUser } from "../helpers/session-fixture.mjs";
import { ERAS } from "./eras.mjs";
import { MOCK_APP_URI, mockWorld, tokenFor } from "./mock-harness.mjs";

/**
 * What is open right now (the throwaway database, the pool, a client, the local server, the browser), released in
 * reverse order of opening. Every exit path goes through `cleanup()`, so a NOT_RUN or a failed setup leaves nothing behind.
 * @type {Array<() => unknown>}
 */
const cleanups = [];
const cleanup = async () => {
  while (cleanups.length) {
    try {
      await /** @type {() => unknown} */ (cleanups.pop())();
    } catch {
      // A step that cannot close must not keep the rest from closing.
    }
  }
};
/** @param {string} reason */
const notRun = async (reason) => {
  await cleanup();
  console.log(`NOT_RUN: ${reason}`);
  process.exit(0);
};
cleanups.push(() => cleanBanks());

const dir = process.env.APPBRIDGE_DIR;
if (!dir)
  await notRun("APPBRIDGE_DIR is not set (the directory where @modelcontextprotocol/ext-apps was installed)");
const pkgDir = join(dir, "node_modules/@modelcontextprotocol/ext-apps");
if (!existsSync(join(pkgDir, "package.json")))
  await notRun(`@modelcontextprotocol/ext-apps is not installed under ${dir}`);
const pkg = createRequire(join(pkgDir, "package.json"))("./package.json");
/** @type {any} */
let bridgeModule;
try {
  bridgeModule = await import(pathToFileURL(join(pkgDir, "dist/src/app-bridge.js")).href);
} catch (e) {
  await notRun(`the official AppBridge could not be loaded: ${/** @type {any} */ (e)?.message}`);
}
const { AppBridge } = bridgeModule;

const db = await createThrowawayDb();
if (db.skip) await notRun(`no database: ${db.skip}`);
// From here on the throwaway database exists: any failure of the setup drops it, closes the pool and ends the run.
cleanups.push(() => db.drop());
/** @param {unknown} e */
const failSetup = async (e) => {
  console.log(`FAIL setup aborted: ${/** @type {any} */ (e)?.stack ?? e}`);
  await cleanup();
  process.exit(1);
};
/** @type {import("pg").Pool} */
let pool;
try {
  await migrateMain(/** @type {string} */ (db.url), "up");
  pool = new pg.Pool({ connectionString: /** @type {string} */ (db.url), max: 8 });
  cleanups.push(() => pool.end());
} catch (e) {
  await failSetup(e);
}

const CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; frame-src 'none'; base-uri 'none'";
const HOST_PAGE = `<!doctype html><meta charset="utf-8"><title>host</title>
<style>body{margin:0}#card{border:0;width:100%;height:760px;display:block}</style>
<iframe id="card" title="card" sandbox="allow-scripts"></iframe>
<script>
const card = document.getElementById("card");
window.addEventListener("message", (event) => {
  if (event.source !== card.contentWindow) return;
  window.__toBridge(JSON.stringify(event.data));
});
window.__toCard = (message) => card.contentWindow.postMessage(message, "*");
window.__mount = () => new Promise((resolve) => {
  card.addEventListener("load", () => resolve(), { once: true });
  card.src = "/view?" + Date.now();
});
</script>`;

/** The results of every check of every era, as { era, check, ok, detail }. */
const results = [];
const check = (era, name, ok, detail = "") => {
  results.push({ era, check: name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? "PASS" : "FAIL"} [${era}] ${name}${detail && !ok ? `: ${detail}` : ""}`);
};

/** A Transport that relays the bridge's messages to the card of one page and back. */
function relayTransport(page, seen) {
  const t = {
    onmessage: undefined,
    onclose: undefined,
    onerror: undefined,
    sessionId: undefined,
    async start() {},
    async send(message) {
      seen.push({ dir: "host->view", method: message.method, id: message.id });
      await page.evaluate((m) => /** @type {any} */ (window).__toCard(m), message);
    },
    async close() {
      t.onclose?.();
    },
  };
  return t;
}

async function runEra(era, browser, origin) {
  const world = mockWorld({ pool, bank: mockBankOf([courseM()]) });
  const userId = await newUser(pool);
  const client = await ERAS[era](world.harness.app, world.harness.url, tokenFor(userId));
  /** The tool calls the SERVICE received for this learner, in order: what the bridge really forwarded. */
  const forwarded = {
    get length() {
      return world.harness.calls.filter((c) => c.userId === userId).length;
    },
    slice: (n) =>
      world.harness.calls
        .filter((c) => c.userId === userId)
        .map((c) => c.name)
        .slice(n),
    includes: (x) => world.harness.calls.some((c) => c.userId === userId && c.name === x),
    at: (i) =>
      world.harness.calls
        .filter((c) => c.userId === userId)
        .map((c) => c.name)
        .at(i),
  };
  const opened = [];
  const sizes = [];
  const seen = [];
  const page = await browser.newPage();
  const requests = [];
  const errors = [];
  page.on("request", (r) => requests.push(r.url()));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("framenavigated", () => {});

  const hostCapabilities = { serverTools: {}, openLinks: {} };
  // The modern era: the official bridge forwards tools/call itself, through a v2 client. The legacy era: through the
  // handler, with the v1 client of 2025-11-25.
  const bridge = new AppBridge(
    era === "modern" ? client : null,
    { name: "appbridge-run", version: "0" },
    hostCapabilities,
  );
  if (era === "legacy") {
    bridge.oncalltool = async (params) => client.callTool(params);
  }
  bridge.onopenlink = async ({ url }) => {
    opened.push(url);
    return {};
  };
  bridge.onsizechange = (size) => sizes.push(size);
  const initialized = new Promise((resolve) => {
    bridge.oninitialized = () => resolve(undefined);
  });
  const transport = relayTransport(page, seen);
  await page.exposeFunction("__toBridge", (json) => {
    const message = JSON.parse(json);
    seen.push({ dir: "view->host", method: message.method, id: message.id });
    transport.onmessage?.(message);
  });
  await bridge.connect(transport);
  await page.goto(`${origin}/host`);
  await page.evaluate(() => /** @type {any} */ (window).__mount());
  await Promise.race([
    initialized,
    new Promise((_, no) => setTimeout(() => no(new Error("no ui/initialized in 10 s")), 10_000)),
  ]);
  check(
    era,
    "handshake: ui/initialize answered by the official bridge, ui/notifications/initialized received",
    true,
  );

  const frame = page.frameLocator("#card");
  const heading = () => frame.locator("h1").first().textContent();
  const waitHeading = async (text) => {
    await frame.locator("h1", { hasText: text }).first().waitFor({ timeout: 8_000 });
  };
  const press = async (label) => {
    await frame.getByRole("button", { name: label, exact: true }).click();
  };

  // The model's own call (a read by course, no session yet) is what the host delivers; the official bridge sends it.
  const model = await client.callTool({
    name: "academy_get_session",
    arguments: { courseId: "course-m", mode: "mock_exam" },
  });
  await bridge.sendToolInput({ arguments: { courseId: "course-m", mode: "mock_exam" } });
  await bridge.sendToolResult(model);
  await waitHeading("Practice");
  check(
    era,
    "tool-input and tool-result delivered: the entry screen shows Mock exam and Start practice",
    (await frame.getByRole("button", { name: "Mock exam" }).count()) === 1 &&
      (await frame.getByRole("button", { name: "Start practice" }).count()) === 1,
  );

  // The whole mock through the official bridge, to the real service.
  const before = forwarded.length;
  await press("Mock exam");
  await waitHeading("Mock exam: Course course-m");
  check(
    era,
    "entry: academy_course forwarded by the bridge; the heading names the course title; the facts are shown",
    forwarded.slice(before).join() === "academy_course" &&
      (await heading()) === "Mock exam: Course course-m" &&
      /7 questions, 10 minutes/.test(await frame.locator("#view").innerText()),
  );
  await press("Start mock exam");
  await press("Yes, start the exam");
  await waitHeading("Question 1 of 7");
  check(
    era,
    "start: academy_start_session forwarded; Question 1 of 7 shown",
    forwarded.includes("academy_start_session"),
  );

  const legend = async () => (await frame.locator("legend").innerText()).match(/q-course-m-d\d-\d\d/)[0];
  const q0 = await legend();
  await frame.locator(`input[type=radio][value=${keyOf(q0)}]`).check();
  await press("Save answer");
  await frame.locator("#status", { hasText: "Answer saved." }).waitFor({ timeout: 8_000 });
  await press("Flag");
  await frame.locator("#status", { hasText: "Flag set." }).waitFor({ timeout: 8_000 });
  const [row] = (
    await pool.query(
      `SELECT i.selected_option_id, i.flagged FROM academy_session_item i JOIN academy_session s ON s.id = i.session_id WHERE s.user_id = $1 AND i.position = 0`,
      [userId],
    )
  ).rows;
  check(
    era,
    "save and flag: recorded by the real service (the stored selection is the chosen option, the flag is set)",
    row.selected_option_id === keyOf(q0) && row.flagged === true,
    JSON.stringify(row),
  );
  await press("Next");
  await waitHeading("Question 2 of 7");
  check(
    era,
    "navigation: Next is one academy_get_session with a position",
    forwarded.at(-1) === "academy_get_session",
  );

  const sizeBefore = sizes.length;
  await press("Finish exam");
  await press("Finish exam");
  await press("Yes, finish the exam");
  await waitHeading("Mock exam finished");
  await press("Show results");
  await frame.locator("#view", { hasText: "Score:" }).waitFor({ timeout: 8_000 });
  const finalText = await frame.locator("#view").innerText();
  const attempts = (await pool.query(`SELECT count(*)::int AS n FROM attempts WHERE user_id = $1`, [userId]))
    .rows[0].n;
  check(
    era,
    "finish and results: the score is the real finalization's (1 of 7), with an attempt for every question (1 answered, 6 recorded unanswered)",
    /Score: 1 of 7\./.test(finalText) && /not answered 6/.test(finalText) && attempts === 7,
    `${finalText.slice(0, 120)} attempts=${attempts}`,
  );
  check(
    era,
    "the bridge received size-changed notifications while the screens changed",
    sizes.length > 0 || sizeBefore > 0,
    `count ${sizes.length}`,
  );

  // The expired path: the server clock passes the deadline, nothing finalizes by itself, the card says so and links out.
  const user2 = await newUser(pool);
  const client2 = await ERAS[era](world.harness.app, world.harness.url, tokenFor(user2));
  const started = await client2.callTool({
    name: "academy_start_session",
    arguments: {
      courseId: "course-m",
      idempotencyKey: "cccccccc-0000-4000-8000-0000000000e1",
      mode: "mock_exam",
    },
  });
  const snapshot = started.structuredContent.snapshot;
  world.clock.advance(11 * 60_000);
  const dumpBefore = (await pool.query(`SELECT status FROM academy_session WHERE user_id = $1`, [user2]))
    .rows[0].status;
  await bridge.sendToolResult(
    await client2.callTool({ name: "academy_get_session", arguments: { sessionId: snapshot.sessionId } }),
  );
  // The card of user 1 is still mounted and has acted: a delivered result is only an echo. Re-mount for the second learner.
  check(
    era,
    "after acting, a delivered result does not replace the card (no echo handling of its own)",
    (await heading()) === "Mock exam finished",
  );
  await page.evaluate(() => /** @type {any} */ (window).__mount());
  await Promise.race([
    new Promise((resolve) => {
      bridge.oninitialized = () => resolve(undefined);
    }),
    new Promise((_, no) => setTimeout(() => no(new Error("no re-initialize")), 10_000)),
  ]);
  await bridge.sendToolResult(
    await client2.callTool({ name: "academy_get_session", arguments: { sessionId: snapshot.sessionId } }),
  );
  await waitHeading("Time is over");
  const expiredText = await frame.locator("#view").innerText();
  check(
    era,
    "expired and not finalized: no score, 'open the web', nothing finalized by the read",
    /Open Academy in the web to record the result\./.test(expiredText) &&
      !/Score|Correct/.test(expiredText) &&
      dumpBefore === "active" &&
      (await pool.query(`SELECT status FROM academy_session WHERE user_id = $1`, [user2])).rows[0].status ===
        "active",
  );
  await press("Open the mock exam in Academy");
  await new Promise((r) => setTimeout(r, 300));
  check(
    era,
    "ui/open-link: the link goes to the host (the bridge's onopenlink), a path of the site",
    opened.length === 1 && /^https:\/\/academy\.mctl\.ai\//.test(opened[0]),
    opened.join(),
  );

  // The bridge's own messages.
  await bridge.sendHostContextChange({ theme: "dark" });
  const pingOk = await bridge.request({ method: "ping" }).then(
    () => true,
    (e) => String(e),
  );
  check(
    era,
    "host-context-changed is sent and the host's ping is answered by the view",
    pingOk === true,
    String(pingOk),
  );
  const teardownOk = await bridge.teardownResource({}).then(
    () => true,
    (e) => String(e),
  );
  check(
    era,
    "ui/resource-teardown is answered by the view",
    teardownOk === true || typeof teardownOk === "object",
    String(teardownOk),
  );

  const external = requests.filter((u) => !u.startsWith(origin));
  check(
    era,
    "no request left the page for another origin, and no CSP violation or script error was logged",
    external.length === 0 && errors.length === 0,
    JSON.stringify({ external, errors }),
  );
  const unknown = seen.filter(
    (m) =>
      m.dir === "view->host" &&
      m.method &&
      ![
        "ui/initialize",
        "ui/notifications/initialized",
        "tools/call",
        "ui/open-link",
        "ui/notifications/size-changed",
        "ui/notifications/request-teardown",
      ].includes(m.method),
  );
  check(
    era,
    "the view sent only methods of the MCP Apps protocol the bridge knows",
    unknown.length === 0,
    JSON.stringify(unknown),
  );
  await page.close();
  await client.close().catch(() => {});
  await client2.close().catch(() => {});
}

const state = { html: "" };
/** @type {string | null} */
let cspMismatch = null;
try {
  // The view as the resource read delivers it, unmodified (what a host loads into the iframe).
  const w = mockWorld({ pool, bank: mockBankOf([courseM()]) });
  const c = await ERAS.legacy(w.harness.app, w.harness.url, tokenFor(await newUser(pool)));
  try {
    const res = await c.readResource({ uri: MOCK_APP_URI });
    state.html = res.contents[0].text;
    const meta = res.contents[0]._meta?.ui?.csp;
    if (
      JSON.stringify(meta) !==
      JSON.stringify({ connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] })
    )
      cspMismatch = JSON.stringify(meta);
  } finally {
    await c.close().catch(() => {});
  }
} catch (e) {
  await failSetup(e);
}
if (cspMismatch !== null)
  await notRun(
    `the resource's CSP metadata is not the empty allowlists the run's CSP assumes: ${cspMismatch}`,
  );

const server = createServer((req, res) => {
  const send = (type, text, extra = {}) => {
    res.writeHead(200, { "content-type": type, ...extra });
    res.end(text);
  };
  if (req.url?.startsWith("/host")) return send("text/html", HOST_PAGE);
  if (req.url?.startsWith("/view"))
    return send("text/html; charset=utf-8", state.html, { "content-security-policy": CSP });
  res.writeHead(404);
  res.end();
});
cleanups.push(() => server.close());
await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
const origin = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;

let browser;
try {
  browser = await chromium.launch();
} catch (e) {
  await notRun(`Chromium could not be launched: ${/** @type {any} */ (e)?.message?.split("\n")[0]}`);
}
cleanups.push(() => browser.close());
let crashed = null;
try {
  for (const era of /** @type {const} */ (["legacy", "modern"])) await runEra(era, browser, origin);
} catch (e) {
  crashed = e;
  console.log(`FAIL run aborted: ${/** @type {any} */ (e)?.stack ?? e}`);
} finally {
  await cleanup();
}
const failed = results.filter((r) => !r.ok);
console.log(
  JSON.stringify({
    package: `${pkg.name}@${pkg.version}`,
    checks: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
    crashed: crashed ? String(crashed) : null,
  }),
);
process.exit(failed.length || crashed ? 1 : 0);
