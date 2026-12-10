import { test, expect, type Browser, type BrowserContext, type Page, type Route } from "@playwright/test";
import {
  createMockStandIn,
  standInKeyOf,
  standInWrongOf,
  type MockStandIn,
} from "../client/src/test-utils/mockSessionStandIn";

// T15 of issue #710 (A7), PR2b: the server-backed mock exam in a real browser, at the two phone widths the
// product supports (360 and 375 px), with the web mock sessions ON. The session API is the stateful stand-in
// of client/src/test-utils/mockSessionStandIn.ts served through page.route (the real server and the real client
// engine are exercised together by client/src/exam/__tests__/webMock.integration.test.ts); this spec shows what
// a learner sees and does in the built client: a reload that resumes, a second device that sees the same exam,
// an exam that expired while the tab was closed, and no sign of a key on the screen before the end. Synthetic
// questions only, no real bank.

const user = {
  user: { id: "u-a7", name: "Test Learner", email: "t@example.test", image: null, githubLogin: "tester" },
  session: { id: "s-a7", userId: "u-a7", expiresAt: "2099-01-01T00:00:00.000Z" },
};

interface Server {
  standIn: MockStandIn;
  /** The offset of the stand-in's clock from the real one; moving it is how time passes on the server. */
  skew: { ms: number };
  calls: { method: string; path: string }[];
  /** A body that carries a key, an explanation and a count that the real server never sends. */
  attemptsPosted: number;
}

function newServer(poison = false): Server {
  const skew = { ms: 0 };
  return {
    standIn: createMockStandIn({ now: () => Date.now() + skew.ms, poison }),
    skew,
    calls: [],
    attemptsPosted: 0,
  };
}

async function install(page: Page, server: Server) {
  await page.route("**/api/auth/get-session**", (r) => r.fulfill({ json: user }));
  await page.route("**/api/sign-in-options", (r) =>
    r.fulfill({ json: { zitadel: null, webMockSessions: true } }),
  );
  await page.route("**/api/attempts", (r) => {
    if (r.request().method() === "POST") server.attemptsPosted += 1;
    return r.fulfill({ json: { attempts: [] } });
  });
  await page.route("**/api/votes/**", (r) => r.fulfill({ json: { score: 0, userValue: 0 } }));
  await page.route("**/api/practice-sessions/**", async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    server.calls.push({ method: req.method(), path: url.pathname });
    const body = req.method() === "POST" ? req.postDataJSON() : undefined;
    const reply = server.standIn.handle(req.method(), url.pathname + url.search, body);
    return route.fulfill({ status: reply.status, json: reply.body as object });
  });
}

async function device(
  browser: Browser,
  server: Server,
  width: number,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width, height: 740 } });
  const page = await context.newPage();
  await install(page, server);
  return { context, page };
}

async function noSideways(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

const stem = (page: Page) => page.locator(".mock-exam-stem");
async function pick(page: Page, optionId: string) {
  await page.locator(`input[type="radio"][value="${optionId}"]`).check();
}
/** At phone width the navigator is a disclosure under the position: open it, then use it. */
async function goTo(page: Page, n: number) {
  await page.getByTestId("mock-nav-summary").click();
  await page.locator(".mock-exam-nav-item").nth(n).click();
}
async function startExam(page: Page) {
  await page.goto("/mock");
  await page.getByTestId("mock-start-button").click();
  await expect(page.getByTestId("mock-exam")).toBeVisible();
  await expect(stem(page)).toContainText("Synthetic stem of q-domain-1-00");
}

for (const width of [360, 375]) {
  test.describe(`at ${width} px`, () => {
    test("the start screen says what the server says: bank size and not proctored; no sideways scroll", async ({
      browser,
    }) => {
      const server = newServer();
      const { context, page } = await device(browser, server, width);
      await page.goto("/mock");
      await expect(page.getByTestId("mock-start")).toBeVisible();
      await expect(page.getByTestId("bank-size")).toHaveText("15 questions");
      await expect(page.getByTestId("mock-not-proctored")).toContainText(
        "not proctored, not an official exam and not a prediction",
      );
      await noSideways(page);
      expect(server.calls.filter((c) => c.path.endsWith("/start"))).toEqual([]);
      await context.close();
    });

    test("a reload in the middle resumes the same exam, answers, flag and timer; a second device sees it too", async ({
      browser,
    }) => {
      const server = newServer();
      const first = await device(browser, server, width);
      await startExam(first.page);
      await expect(first.page.getByTestId("timer")).toContainText("30:00");
      await pick(first.page, standInKeyOf("q-domain-1-00"));
      await expect(first.page.locator(".mock-exam-answered")).toHaveText("1 answered");
      await first.page.getByTestId("mock-flag").click();
      await expect(first.page.getByTestId("mock-flag")).toHaveText("Remove flag");
      await noSideways(first.page);

      // Reload: the exam is on the server; the first question keeps its answer and flag.
      await first.page.reload();
      await expect(first.page.getByTestId("mock-exam")).toBeVisible();
      await expect(first.page.locator(".mock-exam-answered")).toHaveText("1 answered");
      // The timer is the server's: the exam is a little over a minute old at most, not a fresh 30 minutes' guess.
      await expect(first.page.getByTestId("timer")).toContainText(/(29|30):\d\d/);
      await expect(first.page.locator(".mock-exam-nav-item").first()).toHaveClass(/answered/);
      await expect(first.page.locator(".mock-exam-nav-item").first()).toHaveClass(/flagged/);
      expect(server.calls.filter((c) => c.path.endsWith("/start"))).toHaveLength(1);

      // A second device: another browser context, the same account, the same exam.
      const second = await device(browser, server, width);
      await second.page.goto("/mock");
      await expect(second.page.getByTestId("mock-exam")).toBeVisible();
      await expect(second.page.locator(".mock-exam-answered")).toHaveText("1 answered");
      await expect(second.page.getByTestId("timer")).toContainText(/(29|30):\d\d/);
      await goTo(second.page, 0);
      await expect(stem(second.page)).toContainText("q-domain-1-00");
      await expect(
        second.page.locator(`input[type="radio"][value="${standInKeyOf("q-domain-1-00")}"]`),
      ).toBeChecked();
      await noSideways(second.page);
      expect(server.calls.filter((c) => c.path.endsWith("/start"))).toHaveLength(1);

      // The first device catches up with what the second one does on its next read.
      await pick(second.page, standInWrongOf("q-domain-1-00"));
      await expect(
        second.page.locator(`input[type="radio"][value="${standInWrongOf("q-domain-1-00")}"]`),
      ).toBeChecked();
      await first.page.reload();
      await goTo(first.page, 0);
      await expect(
        first.page.locator(`input[type="radio"][value="${standInWrongOf("q-domain-1-00")}"]`),
      ).toBeChecked();
      expect(server.attemptsPosted).toBe(0);
      await first.context.close();
      await second.context.close();
    });

    test("an exam that expired while the tab was closed opens to its results from the server", async ({
      browser,
    }) => {
      const server = newServer();
      const first = await device(browser, server, width);
      await startExam(first.page);
      await pick(first.page, standInKeyOf("q-domain-1-00"));
      await expect(first.page.locator(".mock-exam-answered")).toHaveText("1 answered");
      await first.context.close();

      // The deadline passes on the server while no tab is open.
      server.standIn.setRemaining(-1_000);

      const back = await device(browser, server, width);
      await back.page.goto("/mock");
      await expect(back.page.getByTestId("mock-results")).toBeVisible();
      await expect(back.page.getByTestId("score")).toContainText("1 / 6 correct");
      await expect(back.page.getByTestId("mock-results-expired")).toBeVisible();
      await noSideways(back.page);
      expect(server.calls.filter((c) => c.path.endsWith("/finish"))).toEqual([]);
      expect(server.attemptsPosted).toBe(0);
      await back.context.close();
    });

    test("with a server that sends a key, an explanation and a count, none of it is on the screen before the end", async ({
      browser,
    }) => {
      const server = newServer(true);
      const { context, page } = await device(browser, server, width);
      await startExam(page);
      await pick(page, standInKeyOf("q-domain-1-00"));
      await expect(page.locator(".mock-exam-answered")).toHaveText("1 answered");
      await page.getByRole("button", { name: "Next" }).click();
      await expect(stem(page)).toContainText("q-domain-1-01");
      await pick(page, standInWrongOf("q-domain-1-01"));
      await expect(page.locator(".mock-exam-answered")).toHaveText("2 answered");
      const html = await page.content();
      expect(html).not.toContain("LEAKED-KEY-OR-EXPLANATION");
      expect(html).not.toMatch(/explanation|answerKey/i);
      await expect(page.locator(".correct, .incorrect, [data-correct]")).toHaveCount(0);
      await noSideways(page);
      await context.close();
    });

    test("submitting shows the results the server computed, the explanations of what was answered, and the weakest domain", async ({
      browser,
    }) => {
      const server = newServer();
      const { context, page } = await device(browser, server, width);
      await startExam(page);
      await pick(page, standInKeyOf("q-domain-1-00"));
      await page.getByRole("button", { name: "Next" }).click();
      await pick(page, standInWrongOf("q-domain-1-01"));
      await page.getByRole("button", { name: "Submit exam" }).click();
      await page.locator(".confirm-submit").click();
      await expect(page.getByTestId("mock-results")).toBeVisible();
      await expect(page.getByTestId("score")).toContainText("1 / 6 correct");
      await expect(page.locator(".mock-results-question").first()).toContainText("Correct answer");
      await expect(page.locator(".mock-results-link", { hasText: "Practice" })).toBeVisible();
      await noSideways(page);
      expect(server.attemptsPosted).toBe(0);
      await context.close();
    });
  });
}
