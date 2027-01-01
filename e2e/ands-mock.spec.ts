import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";

// Run against the generated client bundle in a fresh Playwright guest session.
// Never require a quarantined bank to supply a full exam.
const courseId = "ai-native-system-design";
const bundle: { id: string; course_id: string; domain: string }[] = JSON.parse(
  readFileSync(new URL("../client/src/content-bundle.json", import.meta.url), "utf8"),
);
const bank = bundle.filter((q) => q.course_id === courseId);
const quotas = [3, 6, 6, 6, 6, 3];

test("AI-Native System Design: complete a full guest mock across six domains", async ({ page }) => {
  test.setTimeout(90000);
  test.skip(
    quotas.some((need, i) => bank.filter((q) => q.domain === "domain-" + (i + 1)).length < need),
    "Bank below quota",
  );
  await page.goto("/mock");
  await page.getByTestId("course-select").selectOption(courseId);
  await page.getByRole("button", { name: "Start mock exam" }).click();
  const exam = page.getByTestId("mock-exam");
  await expect(exam.getByTestId("mock-course")).toContainText("AI-Native System Design");
  const seen = new Set<string>();
  const counts = quotas.map(() => 0);
  for (let i = 0; i < 30; i++) {
    await expect(exam.locator(".mock-exam-position")).toHaveText("Question " + (i + 1) + " of 30");
    const choices = exam.getByRole("radio");
    await expect(choices).toHaveCount(4);
    const name = await choices.first().getAttribute("name");
    const question = bank.find((q) => "question-" + q.id === name);
    if (!question) throw new Error("Question outside selected course");
    expect(seen.has(question.id)).toBe(false);
    seen.add(question.id);
    const index = quotas.findIndex((_, j) => question.domain === "domain-" + (j + 1));
    if (index < 0) throw new Error("Unknown domain");
    counts[index] += 1;
    await choices.nth(i % 4).check();
    await expect(exam.locator(".mock-exam-answered")).toHaveText(i + 1 + " answered");
    if (i < 29) await exam.getByRole("button", { name: "Next", exact: true }).click();
  }
  expect(counts).toEqual(quotas);
  await exam.getByRole("button", { name: "Submit exam" }).click();
  const results = page.getByTestId("mock-results");
  await expect(results.getByTestId("score")).toContainText("/ 30 correct");
  await expect(results.locator(".count-unanswered")).toHaveText("0 unanswered");
  await expect(results.locator(".domain-score")).toHaveCount(6);
});
