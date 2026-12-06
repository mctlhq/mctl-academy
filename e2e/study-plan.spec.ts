import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import type { BundleQuestion } from "../client/src/services/contentBundle";

// The study plan list on the Progress page (#712) in a real browser. The
// session, the options and the attempts are mocked, so the server under test
// needs no flag and no learner.
const bundle: BundleQuestion[] = JSON.parse(
  readFileSync(new URL("../client/src/content-bundle.json", import.meta.url), "utf8"),
);
const course = "agentic-ai-builder";
const wrong = bundle.find((q) => q.course_id === course)!;

const user = {
  user: { id: "u-plan", name: "Test Learner", email: "t@example.test", image: null, githubLogin: "tester" },
  session: { id: "s-plan", userId: "u-plan", expiresAt: "2099-01-01T00:00:00.000Z" },
};

async function openProgress(page: Page) {
  await page.route("**/api/auth/get-session**", (route) => route.fulfill({ json: user }));
  await page.route("**/api/sign-in-options", (route) =>
    route.fulfill({ json: { zitadel: null, studyPlan: true } }),
  );
  await page.route("**/api/attempts", (route) =>
    route.fulfill({
      json: {
        attempts: [
          {
            questionId: wrong.id,
            domain: wrong.domain,
            correct: false,
            attemptedAt: "2026-09-01T00:00:00.000Z",
          },
        ],
      },
    }),
  );
  await page.addInitScript((id) => localStorage.setItem("mctl_academy_course_id", id), course);
  await page.goto("/dashboard");
  const plan = page.getByRole("region", { name: "From attempts saved to your account" });
  await expect(plan.getByRole("listitem")).toHaveCount(4);
  return plan;
}

test("the study plan links are reached by keyboard in the order of the list", async ({ page }) => {
  const plan = await openProgress(page);
  const links = plan.getByRole("link");
  // Four domains to practise, and a mistake to review in one of them.
  await expect(links).toHaveCount(5);
  await links.first().focus();
  for (let i = 1; i < 5; i += 1) {
    await page.keyboard.press("Tab");
    await expect(links.nth(i)).toBeFocused();
  }

  const practise = plan.getByRole("link", { name: /^Practise this domain/ }).first();
  const target = new URL((await practise.getAttribute("href"))!, page.url());
  expect(target.pathname).toBe("/practice");
  expect(target.searchParams.get("domain")).toMatch(/^domain-/);
  await practise.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(target.href);

  await page.goBack();
  const review = plan.getByRole("link", { name: /^Review mistakes/ });
  await review.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/mistakes$/);
});

test("the study plan fits a 320 px screen", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const plan = await openProgress(page);
  const outside = await plan
    .locator("*")
    .evaluateAll(
      (elements) =>
        elements
          .map((element) => element.getBoundingClientRect())
          .filter((box) => box.width > 0 && (box.left < 0 || box.right > 320.5)).length,
    );
  expect(outside).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});
