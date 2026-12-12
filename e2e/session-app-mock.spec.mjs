import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { mockBankOf, courseM } from "../tests/helpers/mock-fixture.mjs";
import { cleanBanks } from "../tests/helpers/session-fixture.mjs";
import { memoryMock } from "../tests/session-app/mock-memory.mjs";

// T8 (issue #711, A8a task 2): the mock screens of view 2.0.0 driven by keyboard in a sandboxed iframe of
// headless Chromium under the CSP its metadata asks for (connect-src 'none'), through a host stand-in that answers
// tools/call from the DB-free A7 stand-in (tests/session-app/mock-memory.mjs). No database, no MCP route: this is
// the browser side of the view, not of the service (tests/session-app/CONFORMANCE.md lists what that leaves out).
const VIEW = readFileSync(new URL("../tests/session-app/session-widget-2.0.0.html", import.meta.url), "utf8");
const CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; frame-src 'none'; base-uri 'none'";
const HOST_PAGE = `<!doctype html><meta charset="utf-8"><title>host</title>
<style>body{margin:0}#card{border:0;width:100%;height:720px;display:block}</style>
<iframe id="card" title="card" sandbox="allow-scripts"></iframe>
<script>
window.__log = [];
const card = document.getElementById("card");
let delivered = null;
const reply = (message) => card.contentWindow.postMessage({ jsonrpc: "2.0", ...message }, "*");
window.addEventListener("message", async (event) => {
  if (event.source !== card.contentWindow) return;
  const m = event.data;
  window.__log.push({ method: m.method, params: m.params, id: m.id });
  if (m.method === "ui/initialize") {
    reply({ id: m.id, result: { protocolVersion: "2026-01-26", hostInfo: { name: "stand-in", version: "0" },
      hostCapabilities: { serverTools: {}, openLinks: {} }, hostContext: { theme: "light" } } });
  } else if (m.method === "ui/notifications/initialized") {
    if (delivered) reply({ method: "ui/notifications/tool-result", params: delivered });
  } else if (m.method === "tools/call") {
    const res = await fetch("/call", { method: "POST", body: JSON.stringify({ name: m.params.name, args: m.params.arguments }) });
    reply({ id: m.id, result: await res.json() });
  } else if (m.method === "ui/open-link") {
    reply({ id: m.id, result: {} });
  } else if (m.id !== undefined && m.method) {
    reply({ id: m.id, error: { code: -32601, message: "Method not found" } });
  }
});
window.__mount = (result) => new Promise((resolve) => {
  delivered = result;
  window.__log = [];
  card.addEventListener("load", () => resolve(), { once: true });
  card.src = "/view?" + Date.now();
});
</script>`;

const bank = mockBankOf([courseM()]);
/** @type {ReturnType<typeof memoryMock>} */
let mock;
/** @type {import("node:http").Server} */
let server;
let origin = "";
const key = "aaaaaaaa-0000-4000-8000-000000000001";

test.beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const send = (type, text, extra = {}) => {
      res.writeHead(200, { "content-type": type, ...extra });
      res.end(text);
    };
    if (req.url?.startsWith("/host")) return send("text/html", HOST_PAGE);
    if (req.url?.startsWith("/view"))
      return send("text/html; charset=utf-8", VIEW, { "content-security-policy": CSP });
    if (req.url === "/call") {
      const { name, args } = JSON.parse(body);
      return send("application/json", JSON.stringify(mock.tool(name, args)));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
  origin = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
});
test.afterAll(async () => {
  await new Promise((r) => server.close(() => r(undefined)));
  cleanBanks();
});

/** @param {import("@playwright/test").Page} page */
async function open(page) {
  mock = memoryMock({ bank });
  mock.tool("academy_start_session", { courseId: "course-m", idempotencyKey: key, mode: "mock_exam" });
  const requests = [];
  const errors = [];
  page.on("request", (r) => requests.push(r.url()));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${origin}/host`);
  await page.evaluate((r) => window.__mount(r), mock.delivered());
  const frame = page.frameLocator("#card");
  return {
    frame,
    requests,
    errors,
    calls: async () =>
      (await page.evaluate(() => window.__log)).filter((m) => m.method === "tools/call").map((m) => m.params),
    log: () => page.evaluate(() => window.__log),
  };
}

/**
 * Continue, then wait until the read has been answered. The delivered view already shows "Question 1 of 7", so the
 * heading cannot tell; the timer is drawn only from a snapshot the card read itself.
 * @param {Awaited<ReturnType<typeof open>>} c
 */
async function resume(c) {
  await c.frame.locator("button", { hasText: "Continue" }).click();
  await expect(c.frame.locator("#timer")).toBeVisible();
}

test("keyboard only: a whole mock exam, arrow keys write nothing, announcements, focus on each new heading", async ({
  page,
}) => {
  const c = await open(page);
  const h1 = c.frame.locator("h1");
  await expect(c.frame.locator("#status")).toHaveAttribute("aria-live", "polite");
  await page.focus("#card");
  await page.keyboard.press("Tab");
  await expect(c.frame.locator("button", { hasText: "Continue" })).toBeFocused();
  expect(await c.calls()).toHaveLength(0);
  await page.keyboard.press("Enter");
  await expect(h1).toHaveText("Question 1 of 7");
  await expect(h1).toBeFocused();
  const names = async () => (await c.calls()).map((m) => m.name);
  expect(await names()).toEqual(["academy_get_session"]);

  // The first radio is reached by Tab; arrow keys move and select inside the native group and call nothing.
  const radios = c.frame.locator("input[type=radio]");
  const tabTo = async (locator, limit = 30) => {
    for (let n = 0; n < limit; n += 1) {
      if (await locator.evaluate((e) => e === document.activeElement).catch(() => false)) return;
      await page.keyboard.press("Tab");
    }
    throw new Error("not reachable by Tab");
  };
  await tabTo(radios.first());
  const before = (await c.calls()).length;
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  expect((await c.calls()).length).toBe(before);
  expect(mock.rows().items.every((i) => i.selectedOptionId === null)).toBe(true);

  // Save with the keyboard: the stored selection is the focused radio's.
  await tabTo(c.frame.locator("button", { hasText: "Save answer" }));
  await page.keyboard.press("Enter");
  await expect(c.frame.locator("#status")).toHaveText("Answer saved.");
  expect(mock.rows().items.filter((i) => i.selectedOptionId !== null)).toHaveLength(1);
  await expect(c.frame.locator("input[type=radio]:checked")).toHaveCount(1);

  // Next, with Space this time, then the navigator by keyboard, then to Finish.
  await tabTo(c.frame.locator("button", { hasText: "Next" }));
  await page.keyboard.press("Space");
  await expect(h1).toHaveText("Question 2 of 7");
  await expect(h1).toBeFocused();
  await tabTo(c.frame.locator("button", { hasText: "Finish exam" }));
  await page.keyboard.press("Enter");
  await expect(h1).toHaveText("Finish the mock exam");
  await expect(h1).toBeFocused();
  await expect(c.frame.locator("#view")).toContainText("Not answered: 6.");
  await tabTo(c.frame.locator("button", { hasText: /^Finish exam$/ }));
  await page.keyboard.press("Enter");
  // The inline confirmation: the finish is not yet written.
  await expect(c.frame.locator("#view")).toContainText("Finish now?");
  expect((await names()).includes("academy_finish_session")).toBe(false);
  await tabTo(c.frame.locator("button", { hasText: "Yes, finish the exam" }));
  await page.keyboard.press("Enter");
  await expect(h1).toHaveText("Mock exam finished");
  await expect(h1).toBeFocused();
  await tabTo(c.frame.locator("button", { hasText: "Show results" }));
  await page.keyboard.press("Enter");
  await expect(c.frame.locator("#view")).toContainText("Score: ");
  await expect(c.frame.locator("#view")).toContainText("total 7.");

  // Exactly the calls the learner asked for, in order; nothing wrote an answer by itself.
  const seen = await names();
  expect(seen.filter((n) => n === "academy_submit_answer")).toHaveLength(1);
  expect(seen.filter((n) => n === "academy_finish_session")).toHaveLength(1);
  const sent = (await c.log()).map((m) => m.method).filter(Boolean);
  expect(sent).not.toContain("ui/message");
  expect(sent).not.toContain("ui/update-model-context");
  // Under connect-src 'none' nothing but the host page and the view was ever requested.
  expect(
    c.requests.filter(
      (u) =>
        !u.startsWith(`${origin}/host`) &&
        !u.startsWith(`${origin}/view`) &&
        !u.endsWith("/favicon.ico") &&
        !u.endsWith("/call"),
    ),
  ).toEqual([]);
  expect(c.errors.filter((m) => /Content Security Policy|Refused to/i.test(m))).toEqual([]);
});

test("the timer counts down from the server and the clock calls nothing", async ({ page }) => {
  const c = await open(page);
  await c.frame.locator("button", { hasText: "Continue" }).click();
  const timer = c.frame.locator("#timer");
  await expect(timer).toHaveText("10:00");
  await expect(timer).not.toHaveText("10:00", { timeout: 5000 });
  const text = (await timer.textContent()) ?? "";
  expect(text).toMatch(/^9:5\d$/);
  // Nothing is called by the clock: only the Continue read has happened.
  expect(await c.calls()).toHaveLength(1);
});

test("320 px: nothing overflows and every target is at least 44 px, on a question and on the finish screen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const c = await open(page);
  await c.frame.locator("button", { hasText: "Continue" }).click();
  await expect(c.frame.locator("input[type=radio]").first()).toBeVisible();
  const measure = () =>
    c.frame.locator("body").evaluate(() => {
      const box = (e) => e.getBoundingClientRect();
      // A control that is not rendered (the hidden Show result of a running timer, the buttons of a closed
      // navigator) is not a target.
      const targets = [...document.querySelectorAll("button, label, summary")]
        .filter((e) => e.getClientRects().length > 0)
        .map((e) => [e.tagName, box(e).width, box(e).height]);
      return {
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        width: document.documentElement.clientWidth,
        small: targets.filter(([, w, h]) => w < 44 || h < 44),
        count: targets.length,
      };
    });
  const question = await measure();
  expect(question.width).toBe(320);
  expect(question.overflow).toBeLessThanOrEqual(0);
  expect(question.small).toEqual([]);
  expect(question.count).toBeGreaterThanOrEqual(8);
  // The navigator is closed on a narrow screen and opens by keyboard on its summary.
  await expect(c.frame.locator("details")).not.toHaveAttribute("open", "");
  await c.frame.locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(c.frame.locator("details")).toHaveAttribute("open", "");
  const open_ = await measure();
  expect(open_.overflow).toBeLessThanOrEqual(0);
  expect(open_.small).toEqual([]);
  await c.frame.locator("button", { hasText: "Finish exam" }).first().click();
  await expect(c.frame.locator("h1")).toHaveText("Finish the mock exam");
  const finish = await measure();
  expect(finish.overflow).toBeLessThanOrEqual(0);
  expect(finish.small).toEqual([]);
});

test("a mock past its deadline: the learner is told to open the web, no score is drawn", async ({ page }) => {
  const c = await open(page);
  await resume(c);
  await expect(c.frame.locator("h1")).toHaveText("Question 1 of 7");
  mock.advance(11 * 60_000);
  // The timer is derived from the server's numbers at the last read: it still shows time left (nothing asked
  // the server), and Show result is the learner's own request.
  await c.frame
    .locator("#over button, button", { hasText: "Show result" })
    .first()
    .evaluate((b) => {
      b.closest("#over")?.removeAttribute("hidden");
      b.click();
    });
  await expect(c.frame.locator("h1")).toHaveText("Time is over");
  await expect(c.frame.locator("#view")).toContainText("Open Academy in the web to record the result.");
  await expect(c.frame.locator("#view")).not.toContainText(/Score|Correct/);
});

test("the countdown reaches zero in the browser: 0:00, Show result appears and is announced, nothing is asked of the server", async ({
  page,
}) => {
  // A fake clock for the page and its frames: the view's own interval and performance.now run, nothing is poked.
  await page.clock.install();
  const c = await open(page);
  await resume(c);
  await expect(c.frame.locator("h1")).toHaveText("Question 1 of 7");
  const timer = c.frame.locator("#timer");
  const over = c.frame.locator("#over");
  await expect(timer).not.toHaveText("0:00");
  await expect(over).toBeHidden();
  const asked = (await c.calls()).length;

  await page.clock.runFor(5 * 60_000);
  await expect(timer).not.toHaveText("0:00"); // still counting down
  await expect(over).toBeHidden();

  await page.clock.runFor(6 * 60_000);
  await expect(timer).toHaveText("0:00");
  await expect(over).toBeVisible();
  await expect(c.frame.locator("#status")).toHaveText("Time is over. Choose Show result.");
  // The countdown is the view's own arithmetic: it asked the server nothing, and nothing was finalized.
  expect((await c.calls()).length).toBe(asked);
  expect(mock.rows().session.status).toBe("active");

  // Only the learner's own request reaches the server, which then holds the deadline.
  mock.advance(11 * 60_000);
  await over.locator("button", { hasText: "Show result" }).click();
  await expect(c.frame.locator("h1")).toHaveText("Time is over");
  await expect(c.frame.locator("#view")).not.toContainText(/Score|Correct/);
  expect(c.errors).toEqual([]);
});
