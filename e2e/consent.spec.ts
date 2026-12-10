import { test, expect, type Page } from "@playwright/test";

// Client-only: every /api/* answer is mocked (playwright.client.config.ts).
const user = {
  user: { id: "u1", name: "Test Learner", email: "t@example.test", image: null, githubLogin: "tester" },
  session: { id: "s1", userId: "u1", token: "t", expiresAt: "2099-01-01T00:00:00.000Z" },
};
const QUERY = "client_id=example-host&scope=academy%3Aprogress.read+offline_access&sig=s&exp=9";
const REDIRECT = "http://127.0.0.1:9/cb";

async function setup(page: Page, answer: { status: number; json?: unknown }) {
  const bodies: unknown[] = [];
  await page.route("**/api/auth/get-session**", (route) => route.fulfill({ json: user }));
  await page.route("**/api/sign-in-options", (route) =>
    route.fulfill({ json: { zitadel: null, connectedApps: true } }),
  );
  await page.route("**/api/auth/oauth2/public-client**", (route) =>
    route.fulfill({ json: { client_id: "example-host", client_name: "Example Host" } }),
  );
  await page.route("**/api/auth/oauth2/consent", (route) => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({ status: answer.status, json: answer.json });
  });
  // The redirect URI is not reachable in the test; answering it proves the navigation.
  await page.route(`${REDIRECT}**`, (route) => route.fulfill({ status: 200, body: "app" }));
  return bodies;
}

test("keyboard only: Tab reaches Deny then Allow, Enter allows, one decision is sent", async ({ page }) => {
  const bodies = await setup(page, { status: 200, json: { url: `${REDIRECT}?code=abc&state=st` } });
  await page.goto(`/oauth/consent?${QUERY}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Connect Example Host to your Academy progress",
  );
  const deny = page.getByRole("button", { name: "Deny" });
  const allow = page.getByRole("button", { name: "Allow" });
  await expect(deny).not.toBeFocused();
  await expect(allow).not.toBeFocused();
  await deny.focus();
  await page.keyboard.press("Tab");
  await expect(allow).toBeFocused();
  await page.keyboard.press("Enter");
  await page.waitForURL(`${REDIRECT}**`);
  expect(bodies).toEqual([{ accept: true, oauth_query: QUERY }]);
});

test("an app with its own URL scheme gets the answer in a real browser", async ({ page }) => {
  const callback = "cursor://anysphere.cursor-mcp/oauth/callback";
  await setup(page, { status: 200, json: { url: `${callback}?code=abc&state=st` } });
  // No page answers this scheme, so the request for the navigation is what proves it.
  const asked: string[] = [];
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.enable");
  cdp.on("Page.frameRequestedNavigation", (event) => asked.push(event.url));
  await page.goto(
    `/oauth/consent?client_id=dcr_abc&redirect_uri=${encodeURIComponent(callback)}&scope=academy%3Aprogress.read&sig=s`,
  );
  await expect(page.getByTestId("oauth-destination")).toContainText(callback);
  await page.getByRole("button", { name: "Allow" }).click();
  await expect.poll(() => asked).toEqual([`${callback}?code=abc&state=st`]);
  await expect(page.getByRole("heading", { name: "This request cannot be used" })).toHaveCount(0);
});

test("a refused decision that returns to the consent page asks for a new review", async ({ page }) => {
  const fresh = "client_id=example-host&scope=academy%3Aprogress.read&sig=new&exp=10";
  await setup(page, { status: 200, json: { url: `/oauth/consent?${fresh}` } });
  await page.goto(`/oauth/consent?${QUERY}`);
  await page.getByRole("button", { name: "Allow" }).click();
  await expect(page.getByRole("status").filter({ hasText: "This request changed" })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`sig=new`));
});

test("server_error is announced as an alert with a return link and no Allow", async ({ page }) => {
  await setup(page, { status: 200, json: { url: `${REDIRECT}?error=server_error` } });
  await page.goto(`/oauth/consent?${QUERY}`);
  await page.getByRole("button", { name: "Allow" }).click();
  await expect(page.getByRole("alert")).toContainText("could not complete the connection");
  await expect(page.getByRole("link", { name: "Return to Example Host" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Allow" })).toHaveCount(0);
});
