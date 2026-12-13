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

  it("uses the hub footer and leaves course pages off that row", () => {
    const hrefs = mount(AppFooter)
      .findAll("a")
      .map((a) => a.attributes("href"));
    expect(hrefs).toEqual([
      "https://docs.mctl.ai/",
      "https://github.com/mctlhq",
      "https://mctl.ai/contact/",
      "https://mctl.ai/privacy/",
    ]);
  });
});
