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

  it("has one footer, with Academy's own links only", () => {
    const wrapper = mount(AppFooter);
    expect(wrapper.findAll("nav")).toHaveLength(1);
    const hrefs = wrapper
      .get('[aria-label="Academy footer"]')
      .findAll("a")
      .map((a) => a.attributes("href"));
    expect(hrefs).toEqual(["https://github.com/mctlhq/mctl-academy", "/support", "/privacy", "/terms"]);
  });
});
