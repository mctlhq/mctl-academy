import { describe, expect, it } from "vitest";
import { selectMockQuestions } from "../selectMockQuestions";
import type { MockConfig, Question } from "../types";
import { courseCatalog } from "../../services/courseCatalog";
import { questionsForCourse } from "../../services/contentBundle";

function makeQuestion(id: string, domain: string): Question {
  return {
    id,
    domain,
    objective: `${domain}/obj`,
    stem: `Stem ${id}`,
    options: [
      { id: "a", text: "A", correct: true, explanation: "exp a" },
      { id: "b", text: "B", correct: false, explanation: "exp b" },
      { id: "c", text: "C", correct: false, explanation: "exp c" },
      { id: "d", text: "D", correct: false, explanation: "exp d" },
    ],
  };
}

const config: MockConfig = {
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

function bankWithCounts(counts: Record<string, number>): Question[] {
  const questions: Question[] = [];
  for (const [domain, count] of Object.entries(counts)) {
    for (let i = 0; i < count; i++) {
      questions.push(makeQuestion(`${domain}-q${i}`, domain));
    }
  }
  return questions;
}

describe("selectMockQuestions", () => {
  it("T1: returns exactly 6/10/6/8 per domain (30 total) when each domain has enough", () => {
    const bank = bankWithCounts({ "domain-1": 8, "domain-2": 12, "domain-3": 8, "domain-4": 10 });
    const result = selectMockQuestions(bank, config, () => 0.5);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.questions).toHaveLength(30);
    for (const domain of config.domains) {
      expect(result.questions.filter((q) => q.domain === domain.id)).toHaveLength(domain.mockQuestions);
    }
  });

  it("returns a typed shortfall, not a throw or a silent short mock, when a domain is short", () => {
    const bank = bankWithCounts({ "domain-1": 2, "domain-2": 12, "domain-3": 8, "domain-4": 10 });
    const result = selectMockQuestions(bank, config, () => 0.5);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.shortfall).toEqual([{ domain: "domain-1", needed: 6, available: 2 }]);
  });

  it("randomizes selection across repeated calls (not deterministically the same 30)", () => {
    const bank = bankWithCounts({ "domain-1": 20, "domain-2": 20, "domain-3": 20, "domain-4": 20 });
    const first = selectMockQuestions(bank, config, Math.random);
    const second = selectMockQuestions(bank, config, Math.random);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.questions.map((q) => q.id).sort()).not.toEqual(second.questions.map((q) => q.id).sort());
  });

  it("T2: for every available course, the mock fills exactly when every domain has enough questions", () => {
    // Each course carries its own mock configuration in
    // content/courses/<id>.yaml, and a mock draws only from that course's
    // questions — so this has to hold per course, not once globally.
    //
    // This asserts the selector's behaviour, not the health of the bank: a
    // fail-closed quarantine (Source drift) may legitimately leave a course
    // unable to fill its Mock, and the app renders a shortfall panel for
    // that. A test that demanded every course be fillable would block the
    // very PR that withdraws unverified content.
    const available = courseCatalog.filter((c) => c.available);
    expect(available.length).toBeGreaterThan(0);

    for (const course of available) {
      const bank = questionsForCourse(course.id) as Question[];
      const fillable = course.mock.domains.every(
        (d) => bank.filter((q) => q.domain === d.id).length >= d.mockQuestions,
      );
      const result = selectMockQuestions(bank, course.mock as MockConfig);
      expect(result.ok, `course ${course.id}: fillable=${fillable}`).toBe(fillable);
    }
  });

  it("a course's mock never draws a question from another course", () => {
    const course = courseCatalog.find(
      (c) =>
        c.available &&
        c.mock.domains.every(
          (d) => questionsForCourse(c.id).filter((q) => q.domain === d.id).length >= d.mockQuestions,
        ),
    )!;
    const result = selectMockQuestions(
      questionsForCourse(course.id) as Question[],
      course.mock as MockConfig,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const inCourse = new Set(questionsForCourse(course.id).map((q) => q.id));
    for (const q of result.questions) {
      expect(inCourse.has(q.id)).toBe(true);
    }
  });
});

describe("selectMockQuestions with an eight-domain independent course", () => {
  const eight: MockConfig = {
    questionCount: 40,
    timeLimitMinutes: 80,
    discloseBankSize: true,
    domains: [6, 8, 6, 6, 4, 4, 4, 2].map((mockQuestions, i) => ({
      id: `domain-${i + 1}`,
      title: `D${i + 1}`,
      weight: [15, 20, 15, 15, 10, 10, 10, 5][i],
      mockQuestions,
    })),
  };

  it("selects 40 unique questions that match every quota", () => {
    const counts = Object.fromEntries(eight.domains.map((d) => [d.id, d.mockQuestions + 3]));
    const result = selectMockQuestions(bankWithCounts(counts), eight, () => 0.5);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.questions).toHaveLength(40);
    expect(new Set(result.questions.map((q) => q.id)).size).toBe(40);
    for (const d of eight.domains) {
      expect(result.questions.filter((q) => q.domain === d.id)).toHaveLength(d.mockQuestions);
    }
  });

  it("reports the exact shortfall when domain-8 holds one question", () => {
    const counts = Object.fromEntries(eight.domains.map((d) => [d.id, d.mockQuestions + 3]));
    counts["domain-8"] = 1;
    const result = selectMockQuestions(bankWithCounts(counts), eight, () => 0.5);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.shortfall).toContainEqual({ domain: "domain-8", needed: 2, available: 1 });
  });
});
