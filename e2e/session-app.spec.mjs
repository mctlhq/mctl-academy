import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import pg from "pg";
import { Hono } from "hono";
import { createSessionService } from "../server/academy/session/service.mjs";
import { createThrowawayDb, migrateMain } from "../tests/helpers/oauth-db.mjs";
import { ERAS } from "../tests/session-app/eras.mjs";
import {
  SESSION_APP_HTML,
  SESSION_APP_URI,
  createSessionHarness,
  tokenFor,
} from "../tests/session-app/session-harness.mjs";
import { seeded, syntheticBank, syntheticBundle } from "../tests/session-app/synthetic-bank.mjs";

// T9 and the browser side of T3, T2 and T6 (issue #708, slice A5a): the session view in a sandboxed iframe
// of headless Chromium under the CSP its own resource metadata asks for, talking through a host stand-in
// to the real harness and the real A4 service, in both protocol eras. The stand-in host answers the same
// messages as the reference AppBridge of @modelcontextprotocol/ext-apps (ui/initialize, tools/call,
// ui/open-link, ping, teardown), but it is NOT that package: the commercial hosts and the official bridge
// are NOT_RUN in this file (tests/session-app/CONFORMANCE.md).
// The database is created in beforeAll, not at import: Playwright imports this file in the runner process
// as well (even for --list), and only the worker runs beforeAll and afterAll.
/** @type {Awaited<ReturnType<typeof createThrowawayDb>> | undefined} */
let db;
test.skip(!process.env.DATABASE_URL, "DATABASE_URL is not set");
test.describe.configure({ mode: "serial" });

/** @type {pg.Pool} */
let pool;
/** @type {import("node:http").Server} */
let server;
let origin = "";
/** What the node server serves at /view, and the SDK clients behind /call. */
const state = { html: SESSION_APP_HTML, csp: "", hits: [], call: async () => ({}) };

const HOST_PAGE = `<!doctype html><meta charset="utf-8"><title>host</title>
<style>body{margin:0}#card{border:0;width:100%;height:720px;display:block}</style>
<iframe id="card" title="card" sandbox="allow-scripts"></iframe>
<script>
window.__log = [];
window.__caps = { serverTools: {}, openLinks: {} };
window.__openRefusal = false;
const card = document.getElementById("card");
let delivered = null;
const reply = (message) => card.contentWindow.postMessage({ jsonrpc: "2.0", ...message }, "*");
window.addEventListener("message", async (event) => {
  if (event.source !== card.contentWindow) return;
  const m = event.data;
  window.__log.push({ method: m.method, params: m.params, id: m.id });
  if (m.method === "ui/initialize") {
    reply({ id: m.id, result: { protocolVersion: "2026-01-26", hostInfo: { name: "stand-in", version: "0" },
      hostCapabilities: window.__caps, hostContext: { theme: "light" } } });
  } else if (m.method === "ui/notifications/initialized") {
    if (delivered) {
      reply({ method: "ui/notifications/tool-input", params: { arguments: { courseId: "course-one" } } });
      reply({ method: "ui/notifications/tool-result", params: delivered });
    }
  } else if (m.method === "tools/call") {
    const out = await window.__call(m.params.name, m.params.arguments);
    reply({ id: m.id, ...out });
  } else if (m.method === "ui/open-link") {
    reply({ id: m.id, result: window.__openRefusal ? { isError: true } : {} });
  } else if (m.id !== undefined && m.method) {
    reply({ id: m.id, error: { code: -32601, message: "Method not found" } });
  }
});
window.__mount = (result, caps) => new Promise((resolve) => {
  delivered = result;
  window.__caps = caps || window.__caps;
  window.__log = [];
  card.addEventListener("load", () => resolve(), { once: true });
  card.src = "/view?" + Date.now();
});
</script>`;

test.beforeAll(async () => {
  db = await createThrowawayDb();
  test.skip(Boolean(db.skip), db.skip ?? "");
  await migrateMain(db.url, "up");
  pool = new pg.Pool({ connectionString: db.url, max: 8 });
  const app = new Hono();
  app.get("/host", (c) => c.html(HOST_PAGE));
  app.get("/view", (c) =>
    c.body(state.html, 200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": state.csp,
    }),
  );
  // The host shares one in-process harness per test through state.call.
  app.get("/exfiltrate", (c) => {
    state.hits.push(c.req.url);
    return c.text("seen");
  });
  app.post("/call", async (c) => c.json(await state.call(await c.req.json())));
  server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const response = await app.fetch(
      new Request(`http://localhost${req.url}`, {
        method: req.method,
        headers: req.headers,
        ...(body.length ? { body } : {}),
      }),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
  origin = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
});
test.afterAll(async () => {
  await new Promise((r) => (server ? server.close(() => r(undefined)) : r(undefined)));
  await pool?.end();
  await db?.drop();
});

/** The CSP of a resource, as a host derives it from `_meta.ui.csp`: empty allowlists mean 'none'. */
function cspOf(meta) {
  const list = (/** @type {string[] | undefined} */ v) => (v && v.length ? v.join(" ") : "'none'");
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    `connect-src ${list(meta.csp.connectDomains)}`,
    `img-src ${list(meta.csp.resourceDomains)}`,
    `frame-src ${list(meta.csp.frameDomains)}`,
    `base-uri ${list(meta.csp.baseUriDomains)}`,
  ].join("; ");
}

/**
 * One learner, one harness, one era; the page of the stand-in host wired to it.
 *
 * @param {import("@playwright/test").Page} page
 * @param {{ era?: "legacy" | "modern", bank?: any, size?: number, answerable?: boolean, view?: string, seed?: number }} [options]
 */
async function card(
  page,
  { era = "legacy", bank, size = 2, answerable = true, view = SESSION_APP_HTML, seed = 5, csp } = {},
) {
  const theBank = bank ?? syntheticBank(syntheticBundle());
  const userId = randomUUID();
  await pool.query(
    `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, 'n', $1 || '@x.test', true, now(), now())`,
    [userId],
  );
  const service = createSessionService({ pool, bank: theBank, random: seeded(seed) });
  const harness = createSessionHarness({ service, bank: theBank, answerable });
  const client = await ERAS[era](harness.app, harness.url, tokenFor(userId));
  const resource = /** @type {any} */ ((await client.readResource({ uri: SESSION_APP_URI })).contents[0]);
  state.html = view === SESSION_APP_HTML ? resource.text : view;
  state.csp = csp ?? cspOf(resource._meta.ui);
  state.hits.length = 0;
  state.call = async ({ name, args }) => {
    try {
      return { result: await client.callTool({ name, arguments: args }) };
    } catch (error) {
      return { error: { code: -32000, message: String(error) } };
    }
  };
  const requests = [];
  const consoleErrors = [];
  page.on("request", (r) => requests.push(r.url()));
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));
  page.on("pageerror", (e) => consoleErrors.push(String(e)));
  await page.exposeFunction("__call", async (/** @type {string} */ name, /** @type {any} */ args) => {
    const res = await fetch(`${origin}/call`, {
      method: "POST",
      body: JSON.stringify({ name, args }),
      headers: { "content-type": "application/json" },
    });
    return res.json();
  });
  await page.goto(`${origin}/host`);
  // The model's own call: it starts the session and its result is what the host delivers to the card.
  const started = await client.callTool({
    name: "academy_start_session",
    arguments: { courseId: "course-one", idempotencyKey: randomUUID(), size },
  });
  const delivered = await client.callTool({
    name: "academy_get_session",
    arguments: { sessionId: started.structuredContent.snapshot.sessionId },
  });
  return {
    userId,
    client,
    delivered,
    requests,
    consoleErrors,
    frame: page.frameLocator("#card"),
    mount: (/** @type {any} */ result = delivered, caps) =>
      page.evaluate(([r, c]) => window.__mount(r, c), [result, caps]),
    log: () => page.evaluate(() => window.__log),
    calls: async () => (await page.evaluate(() => window.__log)).filter((m) => m.method === "tools/call"),
  };
}

const heading = (c) => c.frame.locator("h1");

for (const era of /** @type {const} */ (["legacy", "modern"])) {
  test.describe(`${era} era`, () => {
    test("keyboard only: a whole session, focus on each new heading, polite announcements", async ({
      page,
    }) => {
      const c = await card(page, { era });
      await c.mount();
      await expect(c.frame.locator("#status")).toHaveAttribute("aria-live", "polite");
      await expect(c.frame.locator("button", { hasText: "Continue" })).toBeVisible();
      expect(await c.calls()).toHaveLength(0);
      await page.focus("#card");
      await page.keyboard.press("Tab");
      await expect(c.frame.locator("button", { hasText: "Continue" })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(heading(c)).toHaveText("Practice question");
      await expect(heading(c)).toBeFocused();
      for (let n = 0; n < 2; n += 1) {
        await page.keyboard.press("Tab");
        await expect(c.frame.locator("input[type=radio]").first()).toBeFocused();
        // Arrow keys move and select inside a native radio group; selecting alone calls nothing.
        const before = (await c.calls()).length;
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("ArrowDown");
        expect((await c.calls()).length).toBe(before);
        await page.keyboard.press("Tab");
        await expect(c.frame.locator("button", { hasText: "Check answer" })).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(heading(c)).toHaveText(/^(Correct|Not correct)$/);
        await expect(heading(c)).toBeFocused();
        await expect(c.frame.locator("#status")).toHaveText(/^Answer recorded: (correct|not correct)\.$/);
        // Since view 1.4.0 each https source is a keyboard stop before Next: tab past them, opening none.
        const sources = await c.frame.locator("button.src").count();
        for (let k = 0; k < sources; k += 1) {
          await page.keyboard.press("Tab");
          await expect(c.frame.locator("button.src").nth(k)).toBeFocused();
        }
        await page.keyboard.press("Tab");
        await expect(c.frame.locator("button", { hasText: /^(Next|See summary)$/ })).toBeFocused();
        await page.keyboard.press("Enter");
      }
      await expect(heading(c)).toHaveText("Practice complete");
      await expect(heading(c)).toBeFocused();
      const names = (await c.calls()).map((m) => m.params.name);
      expect(names).toEqual(["academy_get_session", "academy_submit_answer", "academy_submit_answer"]);
      const rows = await pool.query("SELECT count(*)::int AS n FROM attempts WHERE user_id = $1", [c.userId]);
      expect(rows.rows[0].n).toBe(2);
    });

    test("the card height the host is told never shrinks and stops at the ceiling (views 1.2.0, 1.10.0)", async ({
      page,
    }) => {
      const c = await card(page, { era });
      await c.mount();
      await c.frame.locator("button", { hasText: "Continue" }).click();
      for (let n = 0; n < 2; n += 1) {
        await c.frame.locator("label").first().click();
        await c.frame.locator("button", { hasText: "Check answer" }).click();
        await expect(heading(c)).toHaveText(/^(Correct|Not correct)$/);
        await c.frame.locator("button", { hasText: /^(Next|See summary)$/ }).click();
      }
      await expect(heading(c)).toHaveText("Practice complete");
      const heights = (await c.log())
        .filter((m) => m.method === "ui/notifications/size-changed")
        .map((m) => m.params.height);
      expect(heights.length).toBeGreaterThan(1);
      for (let i = 1; i < heights.length; i += 1) expect(heights[i]).toBeGreaterThanOrEqual(heights[i - 1]);
      expect(Math.max(...heights)).toBeLessThanOrEqual(700);
    });

    test("a card reports its height up to 700, and Next stays in sight in a shorter one (view 1.10.0)", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 320, height: 800 });
      const c = await card(page, { era });
      await c.mount();
      await c.frame.locator("button", { hasText: "Continue" }).click();
      await c.frame.locator("label").first().click();
      await c.frame.locator("button", { hasText: "Check answer" }).click();
      await expect(heading(c)).toHaveText(/^(Correct|Not correct)$/);
      const natural = await c.frame.locator("main").evaluate((m) => m.scrollHeight);
      expect(natural).toBeGreaterThan(560);
      await expect
        .poll(async () =>
          (await c.log())
            .filter((m) => m.method === "ui/notifications/size-changed")
            .map((m) => m.params.height)
            .at(-1),
        )
        .toBe(Math.min(natural, 700));
      // A host that gives less than the card asks for: the last action is stuck to the bottom, no scrolling needed.
      await page.evaluate(() => {
        document.getElementById("card").style.height = "400px";
      });
      const last = c.frame.locator("button", { hasText: /^(Next|See summary)$/ });
      await expect(last).toBeInViewport({ ratio: 1 });
      expect(
        await c.frame.locator("main").evaluate((m) => m.scrollHeight - window.innerHeight),
      ).toBeGreaterThan(0);
      const widths = (await c.log())
        .filter((m) => m.method === "ui/notifications/size-changed")
        .map((m) => m.params.width);
      expect(new Set(widths).size).toBe(1);
    });

    test("no request and no CSP violation from the iframe, under connect-src 'none'", async ({ page }) => {
      const c = await card(page, { era });
      await c.mount();
      await c.frame.locator("button", { hasText: "Continue" }).click();
      await expect(c.frame.locator("input[type=radio]").first()).toBeVisible();
      await c.frame.locator("label").first().click();
      await c.frame.locator("button", { hasText: "Check answer" }).click();
      await expect(c.frame.locator("button", { hasText: "Next" })).toBeVisible();
      const allowed = [`${origin}/host`, `${origin}/view`];
      const seen = c.requests.filter(
        (u) => !allowed.some((a) => u.startsWith(a)) && !u.endsWith("/favicon.ico"),
      );
      expect(seen).toEqual([]);
      expect(c.consoleErrors.filter((m) => /Content Security Policy|Refused to/i.test(m))).toEqual([]);
      const sent = (await c.log()).map((m) => m.method).filter(Boolean);
      expect(sent).not.toContain("ui/message");
      expect(sent).not.toContain("ui/update-model-context");
    });

    test("320 px: nothing overflows and every target is at least 44 px", async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 800 });
      const c = await card(page, { era });
      await c.mount();
      await c.frame.locator("button", { hasText: "Continue" }).click();
      await expect(c.frame.locator("input[type=radio]").first()).toBeVisible();
      const measured = await c.frame.locator("body").evaluate(() => {
        const box = (e) => e.getBoundingClientRect();
        const targets = [...document.querySelectorAll("button, label")].map((e) => [
          e.tagName,
          box(e).width,
          box(e).height,
        ]);
        return {
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          width: document.documentElement.clientWidth,
          small: targets.filter(([, w, h]) => w < 44 || h < 44),
          count: targets.length,
        };
      });
      expect(measured.width).toBe(320);
      expect(measured.overflow).toBeLessThanOrEqual(0);
      expect(measured.small).toEqual([]);
      expect(measured.count).toBeGreaterThanOrEqual(7);
      await c.frame.locator("label").first().click();
      await c.frame.locator("button", { hasText: "Check answer" }).click();
      await expect(heading(c)).toHaveText(/^(Correct|Not correct)$/);
      const after = await c.frame
        .locator("body")
        .evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(after).toBeLessThanOrEqual(0);
    });

    test("T6: a remount with an old delivered result reads nothing and answers nothing until Continue", async ({
      page,
    }) => {
      const c = await card(page, { era });
      await c.mount();
      await c.frame.locator("button", { hasText: "Continue" }).click();
      await c.frame.locator("label").first().click();
      await c.frame.locator("button", { hasText: "Check answer" }).click();
      await expect(heading(c)).toHaveText(/^(Correct|Not correct)$/);
      // The host remounts the card with the result it still holds: the session has moved on since.
      await c.mount(c.delivered);
      await expect(c.frame.locator("button", { hasText: "Continue" })).toBeVisible();
      expect(await c.calls()).toHaveLength(0);
      await expect(c.frame.locator("input[type=radio]")).toHaveCount(0);
      await expect(c.frame.locator("button", { hasText: "Check answer" })).toHaveCount(0);
      await c.frame.locator("button", { hasText: "Continue" }).click();
      await expect(c.frame.locator("input[type=radio]").first()).toBeEnabled();
      await expect(c.frame.locator("main")).toContainText("Answered 1 of 2");
    });

    test("T2: select alone calls nothing; double activation is one call and one attempt", async ({
      page,
    }) => {
      const c = await card(page, { era });
      await c.mount();
      await c.frame.locator("button", { hasText: "Continue" }).click();
      await c.frame.locator("label").nth(1).click();
      await page.waitForTimeout(150);
      expect((await c.calls()).map((m) => m.params.name)).toEqual(["academy_get_session"]);
      await c.frame.locator("button", { hasText: "Check answer" }).dblclick();
      await expect(heading(c)).toHaveText(/^(Correct|Not correct)$/);
      expect((await c.calls()).filter((m) => m.params.name === "academy_submit_answer")).toHaveLength(1);
      const rows = await pool.query("SELECT count(*)::int AS n FROM attempts WHERE user_id = $1", [c.userId]);
      expect(rows.rows[0].n).toBe(1);
    });

    test("without serverTools: no answer control and no call; without openLinks: no link", async ({
      page,
    }) => {
      const c = await card(page, { era });
      await c.mount(c.delivered, { openLinks: {} });
      await expect(c.frame.locator("main")).toContainText("Answering is not available");
      await expect(
        c.frame.locator("input[type=radio], button:has-text('Continue'), button:has-text('Skip')"),
      ).toHaveCount(0);
      expect(await c.calls()).toHaveLength(0);
      await c.mount(c.delivered, { serverTools: {} });
      await expect(c.frame.locator("a, button:has-text('Open practice')")).toHaveCount(0);
    });

    test("not answerable (the server default): a read-only card in a host that can call tools", async ({
      page,
    }) => {
      const c = await card(page, { era, answerable: false });
      await c.mount();
      await expect(c.frame.locator("main")).toContainText("Which");
      await expect(
        c.frame.locator("input[type=radio], button:has-text('Continue'), button:has-text('Skip')"),
      ).toHaveCount(0);
      expect(await c.calls()).toHaveLength(0);
    });
  });
}

test.describe("T3: the card before the answer is a function of the public fields only", () => {
  const bankA = syntheticBank(syntheticBundle({ correctOf: () => "a" }));
  const bankB = syntheticBank(syntheticBundle({ correctOf: () => "d" }));

  /** The card DOM and the messages the view sent, from delivery to the point where an answer could be given. */
  async function preAnswer(page, bank, era) {
    const c = await card(page, { era, bank });
    await c.mount();
    const stale = await c.frame.locator("main").innerHTML();
    await c.frame.locator("button", { hasText: "Continue" }).click();
    await expect(c.frame.locator("input[type=radio]").first()).toBeEnabled();
    const live = await c.frame.locator("main").innerHTML();
    await c.frame.locator("label").first().click();
    const selected = await c.frame.locator("main").innerHTML();
    // The session ids and the idempotency-free messages of the view: ids differ per run, nothing else may.
    const messages = JSON.stringify(
      (await c.log()).filter((m) => m.method !== "ui/notifications/size-changed"),
    ).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "ID");
    return { stale, live, selected, messages };
  }

  for (const era of /** @type {const} */ (["legacy", "modern"])) {
    test(`two banks that differ only in the correct option give byte-identical card DOM and messages, ${era} era`, async ({
      browser,
    }) => {
      const pageA = await browser.newPage();
      const a = await preAnswer(pageA, bankA, era);
      const pageB = await browser.newPage();
      const b = await preAnswer(pageB, bankB, era);
      expect(b.stale).toBe(a.stale);
      expect(b.live).toBe(a.live);
      expect(b.selected).toBe(a.selected);
      expect(b.messages).toBe(a.messages);
      expect(a.live).not.toMatch(/Synthetic explanation|correct answer/);
      await pageA.close();
      await pageB.close();
    });
  }
});

test.describe("T9 detector: a view that fetches is stopped by the CSP and seen by this test", () => {
  const mutated = SESSION_APP_HTML.replace(
    '"use strict";',
    `"use strict"; fetch("${"/exfiltrate"}").catch(() => {});`,
  );

  test("under the CSP the request is refused and reported, and never reaches the server", async ({
    page,
  }) => {
    expect(mutated).not.toBe(SESSION_APP_HTML);
    const c = await card(page, { view: mutated });
    await c.mount();
    await expect
      .poll(() => c.consoleErrors.some((m) => /Content Security Policy|Refused to connect/i.test(m)))
      .toBe(true);
    expect(state.hits).toEqual([]);
  });

  test("without the CSP the same view reaches the server: the check is able to see a request", async ({
    page,
  }) => {
    const c = await card(page, { view: mutated, csp: "" });
    await c.mount();
    await expect.poll(() => state.hits.length).toBeGreaterThan(0);
  });
});

test("open-link: one fixed-origin request, and the address is shown when the host refuses", async ({
  page,
}) => {
  const c = await card(page, { answerable: false });
  await c.mount();
  await c.frame.locator("button", { hasText: "Open practice in Academy" }).click();
  await expect.poll(async () => (await c.log()).filter((m) => m.method === "ui/open-link").length).toBe(1);
  expect((await c.log()).find((m) => m.method === "ui/open-link").params).toEqual({
    url: "https://academy.mctl.ai/practice?course=course-one",
  });
  await page.evaluate(() => {
    window.__openRefusal = true;
  });
  await c.frame.locator("button", { hasText: "Open practice in Academy" }).click();
  await expect(c.frame.locator("#link")).toHaveText(
    "Open https://academy.mctl.ai/practice?course=course-one",
  );
});
