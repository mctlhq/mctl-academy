import { test, expect, type Page } from "@playwright/test";
import { mockableCourse } from "./mockable-course";

const routes = ["/", "/practice", "/mock", "/mistakes", "/dashboard"];

// The five widths this responsive pass was explicitly validated against:
// 375/390 (phone), 768 (tablet — simultaneously T5+T6, see app.css's
// breakpoint reference map), 1024 (desktop nav, streak hidden), 1440
// (full desktop).
const VALIDATION_WIDTHS = [375, 390, 768, 1024, 1440];

// Touch-target ergonomics only matter at phone/tablet widths — 1024/1440
// are mouse-primary, so a 44px minimum would be a false requirement there.
const TOUCH_TARGET_WIDTHS = [375, 390, 768];

const MIN_TOUCH_TARGET_PX = 44;

async function assertNoHorizontalOverflow(page: Page, viewportWidth: number) {
  const { documentWidth, bodyWidth } = await page.evaluate(() => ({
    documentWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
  }));
  // Checked on both: a stray child can overflow the body without the
  // documentElement itself growing, and vice versa.
  expect(documentWidth).toBeLessThanOrEqual(viewportWidth);
  expect(bodyWidth).toBeLessThanOrEqual(viewportWidth);
}

async function assertNavControlsInBounds(page: Page, viewportWidth: number) {
  // Up to 980px the nav links live in the closed off-canvas drawer, so only
  // the always-visible controls (and the burger) are bounded there.
  const selector =
    viewportWidth > 980
      ? ".app-nav-link, .course-select, .mx-logo"
      : ".course-select, .mx-logo, .mctl-site-burger";
  const boxes = await page.locator(selector).evaluateAll((els) =>
    els.map((el) => {
      const rect = el.getBoundingClientRect();
      return { left: rect.left, right: rect.right };
    }),
  );
  expect(boxes.length).toBeGreaterThan(0);
  for (const box of boxes) {
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(viewportWidth);
  }
}

/**
 * Found on a real Pixel 7 during the real-device validation pass (when the
 * header was a two-row grid below 980px; it is now the shared mx-head plus
 * Academy's course row). The course switcher shares that row with the section
 * menu button. Bounds checks alone don't catch overlap between controls on it.
 */
async function assertNoOverlap(page: Page, selectorA: string, selectorB: string) {
  const locA = page.locator(selectorA).first();
  const locB = page.locator(selectorB).first();
  await expect(locA).toBeVisible();
  await expect(locB).toBeVisible();
  const [a, b] = await Promise.all([locA.boundingBox(), locB.boundingBox()]);
  expect(a).not.toBeNull();
  expect(b).not.toBeNull();
  const horizontallySeparate = a!.x + a!.width <= b!.x || b!.x + b!.width <= a!.x;
  const verticallySeparate = a!.y + a!.height <= b!.y || b!.y + b!.height <= a!.y;
  expect(horizontallySeparate || verticallySeparate).toBe(true);
}

/**
 * Measures the height of every element matching `selector` and asserts
 * each is >= MIN_TOUCH_TARGET_PX.
 *
 * Only used for controls whose CSS sets an explicit `min-height`/`height`
 * of >= 2.75rem (44px) — a hard floor CSS enforces regardless of content or
 * which font actually loaded. Controls sized only by padding + line-height
 * (e.g. Practice's `.options button`, the `MButton`-based "Next question"
 * label) are deliberately excluded: their rendered height depends on
 * `--font-display`'s line metrics, which differ between the custom webfont
 * and its `system-ui`/`-apple-system` fallback — asserting a hard pixel
 * floor on those would be measuring font-loading behavior, not layout, and
 * would be liable to flake between environments rather than catch a real
 * regression.
 */
async function assertTouchTargets(page: Page, selector: string) {
  const boxes = await page.locator(selector).evaluateAll((els) =>
    els.map((el) => {
      const rect = el.getBoundingClientRect();
      return { width: rect.width, height: rect.height };
    }),
  );
  expect(boxes.length).toBeGreaterThan(0);
  for (const box of boxes) {
    expect(box.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX);
  }
}

test.describe("responsive layout matrix", () => {
  for (const width of VALIDATION_WIDTHS) {
    test.describe(`${width}px`, () => {
      test.use({ viewport: { width, height: 900 } });

      for (const route of routes) {
        test(`${route} has no horizontal overflow and a bounded nav`, async ({ page }) => {
          await page.goto(route);
          await assertNoHorizontalOverflow(page, width);
          await assertNavControlsInBounds(page, width);
          if (width <= 980) {
            await assertNoOverlap(page, ".mctl-site-burger", ".course-select");
          }
        });
      }
    });
  }

  test.describe("390px", () => {
    test.use({ viewport: { width: 390, height: 844 } });

    test("home exposes installable app metadata", async ({ page }) => {
      await page.goto("/");

      await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", "/manifest.webmanifest");
      const manifest = await page.request.get("/manifest.webmanifest");
      expect(manifest.ok()).toBe(true);
      expect(await manifest.json()).toMatchObject({
        name: "mctl Academy",
        display: "standalone",
        start_url: "/",
      });
    });
  });
});

// Phones: the course bar is one row (course select, account, then the section
// menu button), and its outer edges are the page content's edges.
test.describe("phone course bar", () => {
  for (const width of [320, 375, 411, 480]) {
    for (const route of ["/", "/practice"]) {
      test(`${width}px ${route}: one row, aligned with the page content`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 });
        await page.goto(route);
        const select = page.locator(".app-nav-context .m-select__control");
        const button = page.locator(".app-sections .mctl-site-burger");
        const account = page.locator(".app-sections .mx-account");
        const content = page.locator("#main-content > :first-child");
        await expect(select).toBeVisible();
        await expect(button).toBeVisible();
        await expect(content).toBeVisible();
        await expect(account).toBeVisible();
        const [s, a, b, c, bar] = await Promise.all([
          select.boundingBox(),
          account.boundingBox(),
          button.boundingBox(),
          content.boundingBox(),
          page.locator(".app-sections").boundingBox(),
        ]);
        // One row: both controls share a centre line, which is the bar's
        // (its 1px bottom border aside), and the button follows the select.
        const centre = (box: { y: number; height: number }) => box.y + box.height / 2;
        expect(Math.abs(centre(s!) - centre(b!))).toBeLessThanOrEqual(1);
        expect(Math.abs(centre(s!) - centre(bar!))).toBeLessThanOrEqual(1);
        expect(s!.x + s!.width).toBeLessThanOrEqual(a!.x);
        expect(a!.x + a!.width).toBeLessThanOrEqual(b!.x);
        // The select takes whatever the account and the button leave.
        expect(a!.x - (s!.x + s!.width)).toBeLessThanOrEqual(12);
        expect(b!.x - (a!.x + a!.width)).toBeLessThanOrEqual(12);
        expect(Math.abs(s!.x - c!.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(b!.x + b!.width - (c!.x + c!.width))).toBeLessThanOrEqual(1);
        await assertNoHorizontalOverflow(page, width);
        await expect(button).toHaveAccessibleName("Course sections");
        await expect(button).toHaveText("Sections");

        // Open, the button is still the drawer's close control.
        await button.click();
        await expect(button).toHaveAttribute("aria-expanded", "true");
        await button.click();
        await expect(button).toHaveAttribute("aria-expanded", "false");
      });
    }
  }
});

test.describe("touch targets", () => {
  for (const width of TOUCH_TARGET_WIDTHS) {
    test.describe(`${width}px`, () => {
      test.use({ viewport: { width, height: 900 } });

      test("AppNav controls meet the 44px touch-target convention", async ({ page }) => {
        await page.goto("/");
        await assertTouchTargets(page, width > 980 ? ".app-nav-link" : ".mctl-site-burger");
        await assertTouchTargets(page, ".course-select");
      });

      if (width <= 400) {
        test("the hub logo and course switcher stay labelled, bounded targets", async ({ page }) => {
          await page.goto("/");
          const logo = page.locator(".mx-head .mx-logo");
          await expect(logo).toHaveAccessibleName("MCTL home");
          const logoBox = await logo.boundingBox();
          expect(logoBox!.width).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX);
          expect(logoBox!.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX);

          const select = page.getByTestId("course-select");
          const selectedTitle = (await select.locator("option:checked").textContent())?.trim() ?? "";
          expect(selectedTitle).not.toBe("");
          await expect(select).toHaveAttribute("title", selectedTitle);
        });
      }

      test("Practice's context toggle and report button meet the 44px touch-target convention", async ({
        page,
      }) => {
        await page.goto("/practice");
        await expect(page.locator(".practice .stem")).toBeVisible();

        await assertTouchTargets(page, ".context-toggle");
        await assertTouchTargets(page, ".report-button");
      });

      test("in-progress Mock exam controls meet the 44px touch-target convention", async ({ page }) => {
        await page.goto("/mock");
        // Whichever course's shipped bank can fill its Mock today; the spec
        // tests the exam controls, not the bank.
        await page.getByTestId("course-select").selectOption(mockableCourse());
        await page.getByRole("button", { name: "Start mock exam" }).click();
        await expect(page.getByTestId("mock-exam")).toBeVisible();

        // Up to 620px the navigator is a closed disclosure; its summary is
        // the control, and the items are measured once it is open.
        if (width <= 620) {
          const summary = page.getByTestId("mock-nav-summary");
          await assertTouchTargets(page, ".mock-exam-nav-summary");
          await summary.click();
        }
        await assertTouchTargets(page, ".mock-exam-nav-item");
        // The effective click target is the <label>, not the radio input it
        // wraps (a native radio's intrinsic ~13px box is not what the
        // learner taps).
        await assertTouchTargets(page, ".mock-exam-option");
        await assertTouchTargets(page, ".mock-exam-footer button");
      });
    });
  }
});

test.describe("Practice context panel at 768px", () => {
  test("expanded sidebar does not shrink the question column below the 375px mobile baseline", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 900 });
    await page.goto("/practice");
    await expect(page.locator(".practice .stem")).toBeVisible();
    const mobileBox = await page.locator(".practice-stage > .practice").boundingBox();
    expect(mobileBox).not.toBeNull();

    await page.setViewportSize({ width: 768, height: 900 });
    // Force the worst case: the context panel takes its full inline-sidebar
    // width (15rem) out of the question column, rather than sitting
    // collapsed at 3rem.
    await page.locator(".context-toggle").click();
    await expect(page.locator(".practice-shell.context-open")).toBeVisible();
    const tabletBoxWithContextOpen = await page.locator(".practice-stage > .practice").boundingBox();
    expect(tabletBoxWithContextOpen).not.toBeNull();

    expect(tabletBoxWithContextOpen!.width).toBeGreaterThanOrEqual(mobileBox!.width);
  });
});

test.describe("Practice footer and legal disclaimer", () => {
  /**
   * The footer used to be hidden on Practice/Mistakes up to 680px, because a
   * floating Info pill sat where it would render. The pill is now part of
   * the page flow, so the footer, and with it the independence disclaimer
   * (LEGAL.md), shows on every screen at every width and never sits under
   * the Info toggle.
   */
  for (const width of [375, 390, 620, 680, 700]) {
    test(`${width}px: the footer disclaimer shows on /practice, clear of the Info toggle`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/practice");
      await expect(page.locator(".practice .stem")).toBeVisible();
      const footer = page.locator(".app-footer-safe");
      await footer.scrollIntoViewIfNeeded();
      await expect(page.getByTestId("independence-disclaimer")).toBeVisible();
      const [toggle, footerBox] = await Promise.all([
        page.locator(".context-toggle").boundingBox(),
        footer.boundingBox(),
      ]);
      expect(toggle && footerBox && toggle.y + toggle.height <= footerBox.y).toBeTruthy();
    });
  }

  test("375px: the footer shows on unrelated routes too (Home, Mock, Dashboard)", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 900 });
    for (const route of ["/", "/mock", "/dashboard"]) {
      await page.goto(route);
      await expect(page.locator(".app-footer-safe")).toBeVisible();
    }
  });
});

// The course row borrows .mctl-site-header, whose blurred backdrop is an
// absolute ::before with inset 0. An unpositioned row lets it cover the whole
// viewport: the page stays clickable and in bounds, just unreadable, which no
// overflow or visibility check notices.
for (const width of VALIDATION_WIDTHS) {
  test(`course bar backdrop stays inside the bar at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/mock");
    const { bar, backdrop } = await page.locator(".app-sections").evaluate((el) => ({
      bar: el.getBoundingClientRect().height,
      backdrop: parseFloat(getComputedStyle(el, "::before").height),
    }));
    expect(backdrop).toBeGreaterThan(0);
    expect(backdrop).toBeLessThanOrEqual(bar);
  });
}
