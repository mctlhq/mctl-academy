import { test, expect } from "@playwright/test";

test("the theme follows the system, live, and ignores a stored choice", async ({ page }) => {
  // What the removed theme switch used to write.
  await page.addInitScript(() => localStorage.setItem("academy.theme", "light"));
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-theme", "dark");

  await page.emulateMedia({ colorScheme: "light" });
  await expect(root).toHaveAttribute("data-theme", "light");

  await page.emulateMedia({ colorScheme: "dark" });
  await expect(root).toHaveAttribute("data-theme", "dark");
  await expect(page.getByRole("button", { name: /(light|dark) theme/i })).toHaveCount(0);
});
