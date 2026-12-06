import { beforeEach, describe, expect, it, vi } from "vitest";
import { h } from "vue";
import { RouterView } from "vue-router";
import { flushPromises, mount } from "@vue/test-utils";
import SupportView from "../SupportView.vue";
import AppFooter from "../../components/AppFooter.vue";
import { router } from "../../router";
import { noscriptBody } from "../../seo/noscriptContent.mjs";
import { SUPPORT_LEAD, SUPPORT_TITLE } from "../../seo/supportPage.mjs";
import { SUPPORT_PATH } from "../../seo/spaRoutes.mjs";

// The page and its no-JavaScript text come from one module (supportPage.mjs),
// through two renderers. This file holds the view to the text the server
// sends; tests/support-page.test.mjs holds that text to the fixed wording.

/** The <article> the server puts in the no-JavaScript block of /support. */
function noscriptArticle(): Element {
  const host = document.createElement("div");
  host.innerHTML = noscriptBody({ kind: "page", path: SUPPORT_PATH }, []);
  const article = host.querySelector("article");
  if (!article) throw new Error("/support has no no-JavaScript article");
  return article;
}

const blocks = (root: Element) =>
  [...root.querySelectorAll("h1, h2, h3, p, li")].map((el) => `${el.tagName} ${el.textContent}`);
const links = (root: Element) =>
  [...root.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);
const squeeze = (text: string | null) => (text ?? "").replace(/\s+/g, "");

describe("SupportView", () => {
  it("shows the headings and paragraphs of the no-JavaScript text, in order and to the letter", () => {
    const expected = blocks(noscriptArticle());
    expect(expected[0]).toBe(`H1 ${SUPPORT_TITLE}`);
    expect(expected.length).toBeGreaterThan(5);
    expect(blocks(mount(SupportView).element)).toEqual(expected);
  });

  it("shows no text outside those headings and paragraphs", () => {
    const view = mount(SupportView).element;
    expect(squeeze(view.textContent)).toBe(squeeze(noscriptArticle().textContent));
  });

  it("links the issue tracker, the guide, the privacy page and private vulnerability reporting", () => {
    const view = mount(SupportView).element;
    expect(links(view)).toEqual(links(noscriptArticle()));
    expect(links(view).map(([, href]) => href)).toEqual([
      "https://github.com/mctlhq/mctl-academy/issues",
      "/mcp-guide",
      "/privacy",
      "https://github.com/mctlhq/mctl-academy/security/advisories/new",
    ]);
  });

  it("ends with the same independence disclaimer the footer shows", () => {
    const footer = mount(AppFooter)
      .get('[data-testid="independence-disclaimer"]')
      .text()
      .replace(/\s+/g, " ");
    expect(footer).toContain("not affiliated with, endorsed by, or sponsored by");
    expect(mount(SupportView).findAll("p").at(-1)?.text()).toBe(footer);
  });
});

describe("SupportView head tags and route", () => {
  beforeEach(() => {
    document.head.innerHTML = `
      <meta name="description" content="Site description" />
      <meta property="og:url" content="https://academy.mctl.ai/" />
      <link rel="canonical" href="https://academy.mctl.ai/" />
    `;
  });

  it("sets its own canonical and description on mount and restores the site's on leaving", () => {
    const canonical = () => document.querySelector('link[rel="canonical"]')?.getAttribute("href");
    const description = () => document.querySelector('meta[name="description"]')?.getAttribute("content");
    const wrapper = mount(SupportView);
    expect(canonical()).toBe("https://academy.mctl.ai/support");
    expect(document.querySelector('meta[property="og:url"]')?.getAttribute("content")).toBe(
      "https://academy.mctl.ai/support",
    );
    expect(description()).toBe(SUPPORT_LEAD);

    wrapper.unmount();
    expect(canonical()).toBe("https://academy.mctl.ai/");
    expect(description()).toBe("Site description");
  });

  it("the router serves it at /support under the page's own heading", () => {
    const route = router.resolve(SUPPORT_PATH);
    expect(route.name).toBe("support");
    // router/index.ts keeps the title as a literal; the server takes it from
    // SUPPORT_TITLE.
    expect(route.meta.title).toBe(SUPPORT_TITLE);
  });

  it("a visit to /support renders this view", async () => {
    // Every other test here mounts the component itself, and a route's name and
    // title say nothing about which view it loads.
    // jsdom has no scrolling, and a real navigation asks for it.
    const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    await router.push(SUPPORT_PATH);
    const app = mount({ render: () => h(RouterView) }, { global: { plugins: [router] } });
    await flushPromises();
    expect(app.findComponent(SupportView).exists()).toBe(true);
    app.unmount();
    scroll.mockRestore();
  });
});
