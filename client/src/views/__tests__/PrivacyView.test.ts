import { beforeEach, describe, expect, it, vi } from "vitest";
import { h } from "vue";
import { RouterView } from "vue-router";
import { flushPromises, mount } from "@vue/test-utils";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PrivacyView from "../PrivacyView.vue";
import { router } from "../../router";
import { PRIVACY_DESCRIPTION, PRIVACY_TITLE } from "../../seo/privacyPage.mjs";
import { PRIVACY_PATH } from "../../seo/spaRoutes.mjs";

// The page must be PRIVACY.md as written. The server suite proves the same
// for the no-JavaScript text and that the generated module is current
// (tests/privacy-page.test.mjs); this file proves it for what the view mounts.
const PRIVACY_MD = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "PRIVACY.md"),
  "utf8",
);

/**
 * PRIVACY.md as the words a reader sees, reached without the generator's
 * parser: only the markup characters are taken away. This catches lost,
 * added and reordered text. Markdown the page would show as raw characters
 * stays in the text on both sides and compares equal: the generator refuses
 * it instead (tests/privacy-page.test.mjs, "the generator fails closed").
 */
function wordsOfMarkdown(markdown: string): string {
  return markdown
    .split("\n")
    .filter((line) => !/^\|(?:-+\|)+$/.test(line))
    .map((line) => line.replace(/^#{1,6} /, "").replace(/^- /, ""))
    .join(" ")
    .replace(/\*\*|`/g, "")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The text of every heading, paragraph, list item and table cell, in document order. */
function wordsOfView(root: Element): string {
  return [...root.querySelectorAll("h1, h2, h3, h4, h5, h6, p, li, th, td")]
    .map((el) => el.textContent ?? "")
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

const squeeze = (text: string) => text.replace(/\s+/g, "");

describe("PrivacyView", () => {
  it("shows PRIVACY.md word for word and in order", () => {
    const wrapper = mount(PrivacyView);
    expect(wordsOfView(wrapper.element)).toBe(wordsOfMarkdown(PRIVACY_MD));
  });

  it("shows nothing else: no text outside the policy's own headings, paragraphs, lists and table", () => {
    const wrapper = mount(PrivacyView);
    expect(squeeze(wrapper.element.textContent ?? "")).toBe(squeeze(wordsOfMarkdown(PRIVACY_MD)));
  });

  it("keeps the policy's structure: one h1, every section, list item and table row", () => {
    const wrapper = mount(PrivacyView);
    const lines = PRIVACY_MD.split("\n");
    const tableLines = lines.filter((l) => l.startsWith("|"));
    const ruleRows = tableLines.filter((l) => /^\|(?:-+\|)+$/.test(l));
    expect(wrapper.findAll("h1")).toHaveLength(1);
    expect(wrapper.findAll("h2")).toHaveLength(lines.filter((l) => l.startsWith("## ")).length);
    expect(wrapper.findAll("li")).toHaveLength(lines.filter((l) => l.startsWith("- ")).length);
    expect(wrapper.findAll("table")).toHaveLength(ruleRows.length);
    expect(wrapper.findAll("tr")).toHaveLength(tableLines.length - ruleRows.length);
    expect(wrapper.findAll("code").length).toBe((PRIVACY_MD.match(/`[^`]+`/g) ?? []).length);
    expect(wrapper.findAll("strong").length).toBe((PRIVACY_MD.match(/\*\*[^*]+\*\*/g) ?? []).length);
  });

  it("the comparison notices one changed word", () => {
    let seen = 0;
    const changed = PRIVACY_MD.replace(/\b[a-z]{6,}\b/g, (word) => (++seen === 40 ? "changed" : word));
    expect(changed).not.toBe(PRIVACY_MD);
    expect(wordsOfMarkdown(changed)).not.toBe(wordsOfView(mount(PrivacyView).element));
  });

  it("names the scrolling table after the section heading above it", () => {
    const wrapper = mount(PrivacyView);
    const region = wrapper.get("[role=region]");
    expect(region.attributes("tabindex")).toBe("0");
    const heading = wrapper.get(`[id="${region.attributes("aria-labelledby")}"]`);
    expect(heading.element.tagName).toBe("H2");
    // The nearest heading before the table in PRIVACY.md.
    const before = PRIVACY_MD.slice(0, PRIVACY_MD.indexOf("\n|")).split("\n");
    expect(heading.text()).toBe(
      before
        .filter((l) => l.startsWith("#"))
        .pop()
        ?.replace(/^#+ /, ""),
    );
  });
});

describe("PrivacyView head tags and route", () => {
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
    const wrapper = mount(PrivacyView);
    expect(canonical()).toBe("https://academy.mctl.ai/privacy");
    expect(document.querySelector('meta[property="og:url"]')?.getAttribute("content")).toBe(
      "https://academy.mctl.ai/privacy",
    );
    expect(description()).toBe(PRIVACY_DESCRIPTION);

    wrapper.unmount();
    expect(canonical()).toBe("https://academy.mctl.ai/");
    expect(description()).toBe("Site description");
  });

  it("the router serves it at /privacy under the policy's own heading", () => {
    const route = router.resolve(PRIVACY_PATH);
    expect(route.name).toBe("privacy");
    // router/index.ts keeps the title as a literal so the policy text stays out
    // of the main bundle; the server takes it from PRIVACY.md (PRIVACY_TITLE).
    expect(route.meta.title).toBe(PRIVACY_TITLE);
    expect(PRIVACY_TITLE).toBe(PRIVACY_MD.split("\n")[0].replace(/^# /, ""));
  });

  it("a visit to /privacy renders this view", async () => {
    // Every other test here mounts the component itself, and a route's name and
    // title say nothing about which view it loads.
    // jsdom has no scrolling, and a real navigation asks for it.
    const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    await router.push(PRIVACY_PATH);
    const app = mount({ render: () => h(RouterView) }, { global: { plugins: [router] } });
    await flushPromises();
    expect(app.findComponent(PrivacyView).exists()).toBe(true);
    app.unmount();
    scroll.mockRestore();
  });
});
