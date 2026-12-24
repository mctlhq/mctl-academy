import { describe, expect, it } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import MockStartScreen from "../MockStartScreen.vue";
import type { ExamDataSource } from "../../dataSource";
import type { MockConfig, Question } from "../../types";
import { useRouterLinkStub } from "../../../test-utils/routerLinkStub";

useRouterLinkStub();

const baseConfig: MockConfig = {
  questionCount: 30,
  timeLimitMinutes: 60,
  discloseBankSize: true,
  domains: [
    { id: "domain-1", title: "D1", weight: 20, mockQuestions: 6 },
    { id: "domain-2", title: "D2", weight: 35, mockQuestions: 10 },
    { id: "domain-3", title: "D3", weight: 20, mockQuestions: 6 },
    { id: "domain-4", title: "D4", weight: 25, mockQuestions: 8 },
  ],
};

function makeDataSource(questions: Question[], bankSize: number): ExamDataSource {
  return {
    async getMockConfig() {
      return baseConfig;
    },
    async getQuestions() {
      return questions;
    },
    async getBankSize() {
      return bankSize;
    },
  };
}

function questionsFillingMock(): Question[] {
  return baseConfig.domains.flatMap((domain) =>
    Array.from({ length: domain.mockQuestions }, (_, i) => ({
      id: `${domain.id}-${i}`,
      domain: domain.id,
      objective: `${domain.id}/obj`,
      stem: "Stem",
      options: [
        { id: "a", text: "A", correct: true, explanation: "Why A" },
        { id: "b", text: "B", correct: false, explanation: "Why B" },
        { id: "c", text: "C", correct: false, explanation: "Why C" },
        { id: "d", text: "D", correct: false, explanation: "Why D" },
      ],
    })),
  );
}

describe("MockStartScreen", () => {
  it("T8: displays the live bank size and does not claim a repeat mock is guaranteed fresh", async () => {
    const dataSource = makeDataSource(questionsFillingMock(), 20);
    const wrapper = mount(MockStartScreen, { props: { dataSource } });
    await flushPromises();
    expect(wrapper.find('[data-testid="bank-size"]').text()).toContain("20 questions");
    expect(wrapper.text()).toMatch(/may include questions you have already seen/i);
    expect(wrapper.text()).toMatch(/not guaranteed to be entirely fresh/i);
  });

  it("renders a not-enough-content state when a domain cannot supply its quota", async () => {
    const dataSource = makeDataSource([], 0);
    const wrapper = mount(MockStartScreen, { props: { dataSource } });
    await flushPromises();
    expect(wrapper.find('[data-testid="not-enough-content"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain("Start mock exam");
    expect(wrapper.text()).not.toMatch(/A timed run with this course's question mix/);
    expect(wrapper.find('[data-testid="mock-unavailable-lede"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("Target questions per domain");
    expect(wrapper.find('[data-testid="mock-target-note"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain("How the mock exam works");
  });

  it("names each domain with its question count and share instead of a bare weighting string", async () => {
    const wrapper = mount(MockStartScreen, { props: { dataSource: makeDataSource([], 0) } });
    await flushPromises();
    const rows = wrapper
      .findAll(".mock-start-domains li")
      .map((li) => [li.find(".domain-title").text(), li.find(".domain-count").text().replace(/\s+/g, " ")]);
    expect(rows).toEqual([
      ["D1", "6 · 20%"],
      ["D2", "10 · 33%"],
      ["D3", "6 · 20%"],
      ["D4", "8 · 27%"],
    ]);
    expect(wrapper.text()).not.toMatch(/four domains/);
  });

  it("offers Retry after a load failure and recovers", async () => {
    let fail = true;
    const dataSource = makeDataSource([], 0);
    const getMockConfig = dataSource.getMockConfig;
    dataSource.getMockConfig = async () => {
      if (fail) throw new Error("offline");
      return getMockConfig();
    };
    const wrapper = mount(MockStartScreen, { props: { dataSource } });
    await flushPromises();
    expect(wrapper.find('[data-testid="mock-start-error"]').exists()).toBe(true);
    fail = false;
    await wrapper
      .findAll("button")
      .find((b) => b.text() === "Retry")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="mock-start"]').exists()).toBe(true);
  });
});
