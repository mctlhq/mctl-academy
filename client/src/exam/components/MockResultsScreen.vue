<script setup lang="ts">
import { computed, ref } from "vue";
import { RouterLink } from "vue-router";
import { MButton, MTabs } from "@mctlhq/ui";
import type { ExamSessionState } from "../session";
import { scoreSession } from "../session";
import { domainTitlesFor } from "../../services/courseCatalog";
import RestrictedMarkdown from "./RestrictedMarkdown.vue";
import { weakestDomain } from "../weakestDomain";

const props = defineProps<{ session: ExamSessionState; courseId?: string }>();
defineEmits<{ restart: [] }>();

type Outcome = "correct" | "incorrect" | "unanswered";
type Filter = "all" | "incorrect" | "unanswered";

const score = computed(() => scoreSession(props.session));
const domainTitles = computed(() => domainTitlesFor(props.courseId));

// Unanswered is its own outcome, never folded into "incorrect": a learner
// who ran out of time needs a different next step from one who answered
// wrongly. The three counts always add up to the total.
const rows = computed(() =>
  props.session.questions.map((question, index) => {
    const scored = score.value.perQuestion[index];
    const outcome: Outcome =
      scored.selectedOptionId === undefined ? "unanswered" : scored.isCorrect ? "correct" : "incorrect";
    return { question, index, outcome };
  }),
);

const counts = computed(() => {
  const c = { correct: 0, incorrect: 0, unanswered: 0 };
  for (const row of rows.value) c[row.outcome] += 1;
  return c;
});

const domains = computed(() => {
  const byDomain = new Map<string, { id: string; title: string; correct: number; total: number }>();
  for (const row of rows.value) {
    const id = row.question.domain;
    const entry = byDomain.get(id) ?? { id, title: domainTitles.value[id] ?? id, correct: 0, total: 0 };
    entry.total += 1;
    if (row.outcome === "correct") entry.correct += 1;
    byDomain.set(id, entry);
  }
  return [...byDomain.values()];
});

/**
 * Lowest share correct; a tie goes to the domain that appears first in this
 * exam's questions. Undefined when every domain is perfect. The rule is shared
 * with the server mock's results (../weakestDomain.ts).
 */
const weakestOfExam = computed(() => weakestDomain(domains.value));

const filter = ref<Filter>("all");
const filters: { value: Filter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "incorrect", label: "Incorrect" },
  { value: "unanswered", label: "Unanswered" },
];
function setFilter(value: string) {
  if (filters.some((f) => f.value === value)) filter.value = value as Filter;
}
const visibleRows = computed(() =>
  filter.value === "all" ? rows.value : rows.value.filter((row) => row.outcome === filter.value),
);

const outcomeLabel: Record<Outcome, string> = {
  correct: "✓ Correct",
  incorrect: "✗ Incorrect",
  unanswered: "– Not answered",
};
</script>

<template>
  <section class="mock-results" data-testid="mock-results">
    <h1>Results</h1>
    <p class="mock-results-score" data-testid="score">
      {{ score.correctCount }} / {{ score.totalCount }} correct
    </p>
    <ul class="mock-results-counts" aria-label="Summary">
      <li class="count-correct">
        <strong>{{ counts.correct }}</strong> correct
      </li>
      <li class="count-incorrect">
        <strong>{{ counts.incorrect }}</strong> incorrect
      </li>
      <li class="count-unanswered">
        <strong>{{ counts.unanswered }}</strong> unanswered
      </li>
    </ul>

    <div class="mock-results-actions">
      <MButton
        v-if="counts.incorrect + counts.unanswered > 0"
        :as="RouterLink"
        to="/mistakes"
        class="mock-results-link"
        >Review mistakes</MButton
      >
      <MButton
        v-if="weakestOfExam"
        :as="RouterLink"
        :to="`/practice?domain=${encodeURIComponent(weakestOfExam.id)}`"
        variant="ghost"
        class="mock-results-link"
        >Practice {{ weakestOfExam.title }}</MButton
      >
      <MButton type="button" variant="ghost" class="mock-restart" @click="$emit('restart')"
        >Start a new mock exam</MButton
      >
    </div>

    <section class="mock-results-domains" aria-labelledby="mock-results-domains-title">
      <h2 id="mock-results-domains-title">By domain</h2>
      <ul>
        <li v-for="d in domains" :key="d.id">
          <span>{{ d.title }}</span>
          <span class="domain-score">{{ d.correct }} / {{ d.total }}</span>
        </li>
      </ul>
    </section>

    <section aria-labelledby="mock-results-questions-title">
      <h2 id="mock-results-questions-title">Questions</h2>
      <MTabs
        class="mock-results-filters"
        :model-value="filter"
        :tabs="filters"
        @update:model-value="setFilter"
      >
        <p v-if="visibleRows.length === 0" class="mock-results-none">No questions in this view.</p>
        <ol class="mock-results-list">
          <li
            v-for="row in visibleRows"
            :key="row.question.id"
            class="mock-results-question"
            :class="row.outcome"
            :value="row.index + 1"
          >
            <details>
              <summary>
                <span class="outcome">{{ outcomeLabel[row.outcome] }}</span>
                <span class="mock-results-stem"><RestrictedMarkdown :text="row.question.stem" /></span>
              </summary>
              <ul class="mock-results-options">
                <li
                  v-for="option in row.question.options"
                  :key="option.id"
                  class="mock-results-option"
                  :class="{
                    correct: option.correct,
                    selected: option.id === session.answers[row.question.id],
                  }"
                >
                  <p>
                    <RestrictedMarkdown :text="option.text" />
                    <span v-if="option.correct" class="tag">✓ Correct answer</span>
                    <span v-if="option.id === session.answers[row.question.id]" class="tag">Your answer</span>
                  </p>
                  <p class="mock-results-explanation">
                    <RestrictedMarkdown :text="option.explanation" />
                  </p>
                </li>
              </ul>
              <p v-if="row.outcome === 'unanswered'" class="mock-results-unanswered">Not answered.</p>
            </details>
          </li>
        </ol>
      </MTabs>
    </section>
  </section>
</template>

<style scoped src="./mock-results.css"></style>
