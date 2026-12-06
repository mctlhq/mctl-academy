import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import AppFooter from "../AppFooter.vue";

describe("AppFooter", () => {
  // LEGAL.md states that the independence disclaimer appears in the footer.
  it("shows the independence disclaimer", () => {
    const text = mount(AppFooter).get('[data-testid="independence-disclaimer"]').text();
    expect(text).toContain("not affiliated with, endorsed by, or sponsored by Nebius");
    expect(text).toContain("any other certification vendor");
  });

  it("links Privacy to the site's own /privacy page", () => {
    const privacy = mount(AppFooter)
      .findAll("a")
      .find((a) => a.text() === "Privacy");
    expect(privacy?.attributes("href")).toBe("/privacy");
  });

  it("links Support to the site's own /support page", () => {
    const support = mount(AppFooter)
      .findAll("a")
      .find((a) => a.text() === "Support");
    expect(support?.attributes("href")).toBe("/support");
  });
});
