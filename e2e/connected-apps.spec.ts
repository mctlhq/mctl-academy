import { test, expect, type Page } from "@playwright/test";

// Client-only: every /api/* answer is mocked (playwright.client.config.ts).
const user = {
  user: { id: "u1", name: "Test Learner", email: "t@example.test", image: null, githubLogin: "tester" },
  session: { id: "s1", userId: "u1", token: "t", expiresAt: "2099-01-01T00:00:00.000Z" },
};
const app = {
  clientId: "example-host",
  clientName: "Example Host",
  scopes: ["academy:progress.read"],
  consentedAt: "2026-11-30T10:00:00.000Z",
};

async function setup(page: Page, { connectedApps = true, list = [app] as unknown[] } = {}) {
  const requests: string[] = [];
  await page.route("**/api/auth/get-session**", (route) => route.fulfill({ json: user }));
  await page.route("**/api/sign-in-options", (route) =>
    route.fulfill({ json: connectedApps ? { zitadel: null, connectedApps: true } : { zitadel: null } }),
  );
  const state = { list, deleteStatus: 204, getStatus: 200 };
  await page.route("**/api/account/connections**", (route) => {
    requests.push(`${route.request().method()} ${new URL(route.request().url()).pathname}`);
    if (route.request().method() === "DELETE") {
      if (state.deleteStatus === 204) {
        state.list = [];
        return route.fulfill({ status: 204 });
      }
      return route.fulfill({ status: state.deleteStatus, json: { error: "revocation_failed" } });
    }
    if (state.getStatus !== 200) return route.fulfill({ status: state.getStatus, json: { error: "x" } });
    return route.fulfill({ json: { connections: state.list } });
  });
  return { requests, state };
}

async function openDialog(page: Page) {
  await page.goto("/");
  const summary = page.getByRole("group").locator("summary").first();
  await summary.focus();
  await page.keyboard.press("Enter");
  const item = page.getByRole("button", { name: /Connected apps/ });
  await item.focus();
  await page.keyboard.press("Enter");
  return summary;
}

test("lists the connection, with name, plain-language scopes and the consent time", async ({ page }) => {
  await setup(page);
  await openDialog(page);
  const list = page.getByRole("list", { name: "Connected apps" });
  await expect(list).toContainText("Example Host");
  await expect(list).toContainText("Read your recorded progress");
  await expect(list.locator("time")).toHaveAttribute("datetime", app.consentedAt);
});

test("Disconnect asks for confirmation; cancel keeps the item, confirm removes it", async ({ page }) => {
  const { requests } = await setup(page);
  await openDialog(page);
  await page.getByRole("button", { name: "Disconnect Example Host" }).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("list", { name: "Connected apps" })).toContainText("Example Host");
  expect(requests.filter((r) => r.startsWith("DELETE"))).toHaveLength(0);

  await page.getByRole("button", { name: "Disconnect Example Host" }).click();
  await page.locator(".confirm-submit").click();
  await expect(page.getByText("No apps are connected.")).toBeVisible();
  expect(requests).toContain("DELETE /api/account/connections/example-host");
});

test("a failed DELETE shows an alert and keeps the item", async ({ page }) => {
  const { state } = await setup(page);
  state.deleteStatus = 500;
  await openDialog(page);
  await page.getByRole("button", { name: "Disconnect Example Host" }).click();
  await page.locator(".confirm-submit").click();
  await expect(page.getByRole("alert")).toContainText("Could not disconnect");
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("list", { name: "Connected apps" })).toContainText("Example Host");
});

test("a failed GET shows Retry, not the empty state", async ({ page }) => {
  const { state } = await setup(page);
  state.getStatus = 500;
  await openDialog(page);
  await expect(page.getByText("Could not load your connected apps.")).toBeVisible();
  await expect(page.getByText("No apps are connected.")).toHaveCount(0);
  state.getStatus = 200;
  const dialog = page.getByRole("dialog", { name: "Connected apps" });
  await dialog.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByRole("list", { name: "Connected apps" })).toContainText("Example Host");
});

test("focus returns to the menu after the dialog closes", async ({ page }) => {
  await setup(page);
  await openDialog(page);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("list", { name: "Connected apps" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Connected apps/ })).toBeFocused();
});

test("flag off: no menu item and no request to /api/account/connections", async ({ page }) => {
  const { requests } = await setup(page, { connectedApps: false });
  await page.goto("/");
  await page.getByRole("group").locator("summary").first().click();
  await expect(page.getByRole("button", { name: "Log out" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Connected apps/ })).toHaveCount(0);
  expect(requests).toHaveLength(0);
});
