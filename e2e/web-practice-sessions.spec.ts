import { test, expect, type Page, type Route } from "@playwright/test";

// T10 of issue #709 (A6): the web practice screen with the web practice sessions ON, in a real browser, by
// keyboard and at phone width. The session API is a stateful stand-in served by page.route (the real server and
// the real client engine are exercised together by client/src/practice/__tests__/webSessions.integration.test.ts):
// this spec shows what a learner sees and does in the built client. Synthetic questions only, no real bank.

const SESSION = "11111111-1111-4111-8111-111111111111";
const COURSE = "agentic-ai-builder";
const TOTAL = 3;
const user = {
  user: { id: "u-a6", name: "Test Learner", email: "t@example.test", image: null, githubLogin: "tester" },
  session: { id: "s-a6", userId: "u-a6", expiresAt: "2099-01-01T00:00:00.000Z" },
};

// A JSON body as the page sent it; the tests read named fields of it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = any;
type Calls = { method: string; path: string; body: Body }[];

// The server's option order changes with the question (as a session's order does), so that "the same order
// after a reload or on a second device" is a statement about the server's order, not about a fixed default.
const orderOf = (n: number) => {
  const base = ["c", "a", "d", "b"];
  const shift = n % 4;
  return [...base.slice(shift), ...base.slice(0, shift)];
};
const options = (n: number) =>
  orderOf(n).map((id) => ({
    id,
    text: `Synthetic option ${id.toUpperCase()} of question ${n}, long enough to wrap on a narrow phone screen`,
  }));
const card = (n: number) => ({
  position: n,
  questionId: `q-syn-${n}`,
  questionRevision: `rev-${n}`,
  domainTitle: "Synthetic domain",
  stem: `Synthetic stem ${n}: which option is the right one, and why does it hold on a narrow screen?`,
  options: options(n),
});
const snapshot = (n: number, answered: number, skipped: number, over: Record<string, unknown> = {}) => ({
  sessionId: SESSION,
  mode: "practice",
  courseId: COURSE,
  domainId: null,
  filter: "remaining",
  status: n >= TOTAL ? "finished" : "active",
  ...(n >= TOTAL ? { finishedReason: "completed" } : {}),
  sessionVersion: 1 + n,
  expiresAt: "2099-01-01T00:00:00.000Z",
  counts: { total: TOTAL, answered, correct: answered, skipped, withdrawn: 0, remaining: TOTAL - n },
  currentItem: n >= TOTAL ? null : card(n),
  ...over,
});

interface Server {
  /** The session of this server, shared by every page that is installed on it (a second tab or device). */
  state: { position: number; answered: number; skipped: number; active: boolean };
  calls: Calls;
  /** Make the session routes fail (true) or work (false). */
  failing: { value: boolean };
  /** An active session of another selection already exists. */
  existing: { value: boolean };
}

async function install(page: Page, shared?: Server): Promise<Server> {
  const server: Server = shared ?? {
    state: { position: 0, answered: 0, skipped: 0, active: false },
    calls: [],
    failing: { value: false },
    existing: { value: false },
  };
  const state = server.state;
  await page.route("**/api/auth/get-session**", (r) => r.fulfill({ json: user }));
  await page.route("**/api/sign-in-options", (r) => {
    server.calls.push({ method: r.request().method(), path: "/api/sign-in-options", body: undefined });
    return r.fulfill({ json: { zitadel: null, webPracticeSessions: true } });
  });
  await page.route("**/api/attempts", (r) => {
    server.calls.push({
      method: r.request().method(),
      path: "/api/attempts",
      body: r.request().postDataJSON?.(),
    });
    return r.fulfill({ json: { attempts: [] } });
  });
  await page.route("**/api/votes/**", (r) => r.fulfill({ json: { score: 0, userValue: 0 } }));
  await page.route("**/api/practice-sessions/**", async (route: Route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const body = req.method() === "POST" ? req.postDataJSON() : undefined;
    server.calls.push({ method: req.method(), path, body });
    if (server.failing.value)
      return route.fulfill({ status: 503, json: { error: "temporarily_unavailable" } });
    if (path.endsWith("/session")) {
      if (server.existing.value) {
        return route.fulfill({
          json: {
            snapshot: snapshot(state.position, state.answered, state.skipped, { domainId: "domain-2" }),
          },
        });
      }
      // A session started by any page is the active one until it is finished: a reload or a second device
      // reads it by course, as the real server answers.
      if (state.active && state.position < TOTAL) {
        return route.fulfill({ json: { snapshot: snapshot(state.position, state.answered, state.skipped) } });
      }
      return route.fulfill({ status: 404, json: { error: "not_found" } });
    }
    if (path.endsWith("/start")) {
      state.active = true;
      state.position = 0;
      state.answered = 0;
      state.skipped = 0;
      return route.fulfill({ json: { snapshot: snapshot(0, 0, 0), resumed: false } });
    }
    if (path.endsWith("/submit")) {
      const at = state.position++;
      if (body.action === "skip") {
        state.skipped += 1;
        return route.fulfill({
          json: {
            feedback: { position: at, questionId: `q-syn-${at}`, status: "skipped" },
            snapshot: snapshot(state.position, state.answered, state.skipped),
            replayed: false,
          },
        });
      }
      state.answered += 1;
      return route.fulfill({
        json: {
          feedback: {
            position: at,
            questionId: `q-syn-${at}`,
            stem: card(at).stem,
            options: options(at).map((o) => ({
              ...o,
              explanation: `Why ${o.id.toUpperCase()}: a synthetic explanation.`,
            })),
            selectedOptionId: body.optionId,
            correct: body.optionId === "a",
            correctOptionId: "a",
            sources: [],
            attemptedAt: "2026-12-07T10:00:00.000Z",
          },
          snapshot: snapshot(state.position, state.answered, state.skipped),
          replayed: false,
        },
      });
    }
    return route.fulfill({ status: 404, json: { error: "not_found" } });
  });
  await page.addInitScript((id) => localStorage.setItem("mctl_academy_course_id", id), COURSE);
  return server;
}

const submits = (s: Server) => s.calls.filter((c) => c.path.endsWith("/submit"));
const toAttempts = (s: Server) => s.calls.filter((c) => c.method === "POST" && c.path === "/api/attempts");

test("a whole session by keyboard: 2 answers, n goes on, s skips, and nothing is posted to /api/attempts", async ({
  page,
}) => {
  const server = await install(page);
  await page.goto("/practice");
  const stem = page.locator(".practice .stem");
  await expect(stem).toContainText("Synthetic stem 0");
  await expect(page.locator(".practice .progress")).toContainText("Question 1 of 3");

  // Key 2 is the second option of the server's order, which here is option A, the right one.
  await page.keyboard.press("2");
  await expect(page.locator(".practice .feedback .verdict").first()).toBeVisible();
  expect(submits(server)[0].body).toMatchObject({ action: "answer", optionId: "a", questionId: "q-syn-0" });
  await page.keyboard.press("n");
  await expect(stem).toContainText("Synthetic stem 1");
  await page.keyboard.press("s");
  await expect(stem).toContainText("Synthetic stem 2");
  expect(submits(server)[1].body).toMatchObject({ action: "skip", questionId: "q-syn-1" });
  await page.keyboard.press("1");
  await expect(page.locator(".practice .feedback .verdict").first()).toBeVisible();
  await page.keyboard.press("n");
  await expect(page.getByTestId("session-terminal")).toBeVisible();
  await expect(page.getByTestId("session-terminal")).toContainText("Session complete");
  expect(toAttempts(server)).toEqual([]);

  // The next session is the learner's choice, and is a plain remaining start of 50.
  await page.getByRole("button", { name: "Start next 50" }).focus();
  await page.keyboard.press("Enter");
  await expect(stem).toContainText("Synthetic stem 0");
  const start = server.calls.filter((c) => c.path.endsWith("/start")).at(-1)!;
  expect(start.body).toMatchObject({ filter: "remaining", size: 50 });
  expect(start.body.replace).toBeUndefined();
});

/** What a learner sees of the session: the question, the position line and the options in order. */
const screen = async (page: Page) => ({
  stem: await page.locator(".practice .stem").innerText(),
  progress: await page.locator(".practice .progress").innerText(),
  options: await page.locator(".practice .options button").allInnerTexts(),
});

test("a reload in the middle of a session resumes the same question, position and option order", async ({
  page,
}) => {
  const server = await install(page);
  await page.goto("/practice");
  await expect(page.locator(".practice .stem")).toContainText("Synthetic stem 0");
  await page.keyboard.press("2");
  await expect(page.locator(".practice .feedback .verdict").first()).toBeVisible();
  await page.keyboard.press("n");
  await expect(page.locator(".practice .stem")).toContainText("Synthetic stem 1");
  const before = await screen(page);
  // The order is the server's for this question, not the default one of question 0.
  expect(before.options[0]).toContain("of question 1");
  expect(before.options.map((o) => o.match(/option ([A-D])/i)![1])).toEqual(["A", "D", "B", "C"]);
  const startsBefore = server.calls.filter((c) => c.path.endsWith("/start")).length;
  const submitsBefore = submits(server).length;
  // The nav and the practice screen share one read of the options per page load.
  const optionReads = () => server.calls.filter((c) => c.path === "/api/sign-in-options").length;
  expect(optionReads()).toBe(1);

  await page.reload();
  await expect(page.locator(".practice .stem")).toContainText("Synthetic stem 1");
  expect(await screen(page)).toEqual(before);
  expect(optionReads()).toBe(2);
  // Nothing was started or answered by the reload: it only read the session.
  expect(server.calls.filter((c) => c.path.endsWith("/start")).length).toBe(startsBefore);
  expect(submits(server).length).toBe(submitsBefore);
  expect(toAttempts(server)).toEqual([]);

  // And it goes on from there by keyboard.
  await page.keyboard.press("1");
  await expect(page.locator(".practice .feedback .verdict").first()).toBeVisible();
  expect(submits(server).at(-1)!.body).toMatchObject({ questionId: "q-syn-1", optionId: "a" });
});

test("a second browser context resumes the same session, and a reload of the first catches up with it", async ({
  page,
  browser,
}) => {
  const server = await install(page);
  await page.goto("/practice");
  await expect(page.locator(".practice .stem")).toContainText("Synthetic stem 0");
  await page.keyboard.press("2");
  await expect(page.locator(".practice .feedback .verdict").first()).toBeVisible();
  await page.keyboard.press("n");
  await expect(page.locator(".practice .stem")).toContainText("Synthetic stem 1");
  const first = await screen(page);

  // A second device: its own context, no shared storage, the same server.
  const other = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const second = await other.newPage();
    await install(second, server);
    const startsBefore = server.calls.filter((c) => c.path.endsWith("/start")).length;
    await second.goto("/practice");
    await expect(second.locator(".practice .stem")).toContainText("Synthetic stem 1");
    expect(await screen(second)).toEqual(first);
    // It joined the session: it started nothing.
    expect(server.calls.filter((c) => c.path.endsWith("/start")).length).toBe(startsBefore);

    // The second device answers; the first, reloaded, shows the new position and that question's order.
    await second.keyboard.press("1");
    await expect(second.locator(".practice .feedback .verdict").first()).toBeVisible();
    await second.keyboard.press("n");
    await expect(second.locator(".practice .stem")).toContainText("Synthetic stem 2");
    const moved = await screen(second);
    expect(moved.options).not.toEqual(first.options);
    await page.reload();
    await expect(page.locator(".practice .stem")).toContainText("Synthetic stem 2");
    expect(await screen(page)).toEqual(moved);
  } finally {
    await other.close();
  }
  expect(toAttempts(server)).toEqual([]);
});

test("a failed session API shows an error and a retry, by keyboard, and shows no question", async ({
  page,
}) => {
  const server = await install(page);
  server.failing.value = true;
  await page.goto("/practice");
  const error = page.getByTestId("session-error");
  await expect(error).toBeVisible();
  await expect(page.locator(".practice .stem")).toHaveCount(0);
  await expect(page.locator(".practice .options")).toHaveCount(0);

  server.failing.value = false;
  await page.getByTestId("session-retry").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".practice .stem")).toContainText("Synthetic stem 0");
  expect(toAttempts(server)).toEqual([]);
});

test("the replace notice offers keep and replace by keyboard and changes nothing until confirmed", async ({
  page,
}) => {
  const server = await install(page);
  server.existing.value = true;
  await page.goto("/practice");
  const notice = page.getByTestId("session-replace");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("ends the active session");
  expect(server.calls.filter((c) => c.method === "POST" && c.path.includes("practice-sessions"))).toEqual([]);
  await page.getByTestId("session-replace-cancel").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".practice .stem")).toContainText("Synthetic stem 0");
  expect(server.calls.filter((c) => c.method === "POST" && c.path.includes("practice-sessions"))).toEqual([]);
});

// 375 px is the narrowest width the repo's own mobile spec holds. At 320 px the header of the card (Info, the vote
// widget of a signed-in learner, Report) already overflows in the unchanged card markup: a finding for the card,
// not for the session screens (see the report).
for (const width of [360, 375]) {
  test(`the session screens fit a ${width}px phone: card, feedback, error, replace notice, end of session`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 700 });
    const server = await install(page);
    const overflow = () =>
      page.evaluate((w) => {
        const wide = document.documentElement.scrollWidth > w + 0.5;
        const out = [...document.querySelectorAll<HTMLElement>("main *")].filter((el) => {
          const box = el.getBoundingClientRect();
          return box.width > 0 && (box.left < -0.5 || box.right > w + 0.5);
        });
        return { wide, out: out.map((el) => el.className || el.tagName).slice(0, 5) };
      }, width);

    server.existing.value = true;
    await page.goto("/practice");
    await expect(page.getByTestId("session-replace")).toBeVisible();
    expect(await overflow()).toEqual({ wide: false, out: [] });
    await page.getByTestId("session-replace-cancel").click();

    await expect(page.locator(".practice .stem")).toContainText("Synthetic stem 0");
    expect(await overflow()).toEqual({ wide: false, out: [] });
    // Every option is a tap target of a usable size.
    for (const box of await page
      .locator(".practice .options button")
      .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height))) {
      expect(box).toBeGreaterThanOrEqual(40);
    }
    await page
      .locator(".practice .options button")
      .nth(1)
      .tap()
      .catch(() => page.locator(".practice .options button").nth(1).click());
    await expect(page.locator(".practice .feedback .verdict").first()).toBeVisible();
    expect(await overflow()).toEqual({ wide: false, out: [] });

    for (let i = 0; i < 3; i++) {
      if (i > 0) await page.locator(".practice .options button").first().click();
      await page.locator(".practice .practice-actions .next").click();
    }
    await expect(page.getByTestId("session-terminal")).toBeVisible();
    expect(await overflow()).toEqual({ wide: false, out: [] });

    server.failing.value = true;
    await page.reload();
    await expect(page.getByTestId("session-error")).toBeVisible();
    expect(await overflow()).toEqual({ wide: false, out: [] });
  });
}
