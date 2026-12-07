<script setup lang="ts">
/**
 * The results of a finished server-backed mock (issue #710, A7, PR2b). Same layout and classes as
 * MockResultsScreen. The numbers are the SERVER's summary, never recomputed here: the score, the per-domain
 * counts and the denominator in which an unanswered question is counted and a withdrawn one is not. The weakest
 * domain is the one shared rule (../weakestDomain.ts), the same as the client mock's.
 */
import { computed, ref } from "vue";
import { RouterLink } from "vue-router";
import { MButton, MTabs } from "@mctlhq/ui";
import { domainTitlesFor } from "../../services/courseCatalog";
import type { ResultsState } from "../useServerMockSession";
import type { MockResultItem } from "../mockSession";
import { weakestDomain } from "../weakestDomain";
import RestrictedMarkdown from "./RestrictedMarkdown.vue";

const props = defineProps<{ results: ResultsState; courseId?: string; reason?: string }>();
defineEmits<{ restart: []; retry: [] }>();

type Outcome = "correct" | "incorrect" | "unanswered" | "withdrawn";
type Filter = "all" | "incorrect" | "unanswered";

const ready = computed(() => (props.results.status === "ready" ? props.results : null));
const domainTitles = computed(() => domainTitlesFor(props.courseId));

const domains = computed(() =>
  (ready.value?.summary.domains ?? []).map((d) => ({
    id: d.domainId,
    title: d.title ?? domainTitles.value[d.domainId] ?? d.domainId,
    correct: d.correct,
    total: d.total,
  })),
);
const weakest = computed(() => weakestDomain(domains.value));

const counts = computed(() => {
  const c = { correct: 0, incorrect: 0, unanswered: 0, withdrawn: 0 };
  for (const d of ready.value?.summary.domains ?? []) {
    c.correct += d.correct;
    c.incorrect += d.incorrect;
    c.unanswered += d.unanswered;
    c.withdrawn += d.withdrawn;
  }
  return c;
});

function outcomeOf(item: MockResultItem): Outcome {
  if (item.kind === "answered") return item.correct ? "correct" : "incorrect";
  return item.kind;
}
const rows = computed(() => (ready.value?.items ?? []).map((item) => ({ item, outcome: outcomeOf(item) })));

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
  withdrawn: "– No longer available",
};
</script>

<template>
  <section v-if="results.status === 'loading'" class="mock-results" data-testid="mock-results-loading">
    <h1>Results</h1>
    <p role="status" aria-live="polite">Loading your results…</p>
  </section>

  <section v-else-if="results.status === 'error'" class="mock-results" data-testid="mock-results-error">
    <h1>Results</h1>
    <p role="alert">
      Your exam has ended, but we could not load the results right now. Nothing was lost: your answers are
      recorded.
    </p>
    <MButton type="button" data-testid="mock-results-retry" @click="$emit('retry')">Try again</MButton>
  </section>

  <section v-else-if="ready" class="mock-results" data-testid="mock-results">
    <h1>Results</h1>
    <p v-if="reason === 'expired'" class="mock-results-reason" data-testid="mock-results-expired">
      Time ran out, so the exam was ended for you.
    </p>
    <p class="mock-results-score" data-testid="score">
      {{ ready.summary.score.correct }} / {{ ready.summary.score.denominator }} correct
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
    <p v-if="counts.withdrawn > 0" class="mock-results-reason" data-testid="mock-results-withdrawn">
      {{ counts.withdrawn }} question{{ counts.withdrawn === 1 ? " was" : "s were" }} withdrawn from the
      course while you took this exam and {{ counts.withdrawn === 1 ? "is" : "are" }} not counted.
    </p>

    <div class="mock-results-actions">
      <MButton
        v-if="counts.incorrect + counts.unanswered > 0"
        :as="RouterLink"
        to="/mistakes"
        class="mock-results-link"
        >Review mistakes</MButton
      >
      <MButton
        v-if="weakest"
        :as="RouterLink"
        :to="`/practice?domain=${encodeURIComponent(weakest.id)}`"
        variant="ghost"
        class="mock-results-link"
        >Practice {{ weakest.title }}</MButton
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
            :key="row.item.position"
            class="mock-results-question"
            :class="row.outcome"
            :value="row.item.position + 1"
          >
            <details>
              <summary>
                <span class="outcome">{{ outcomeLabel[row.outcome] }}</span>
                <span class="mock-results-stem">
                  <RestrictedMarkdown
                    v-if="row.item.kind === 'answered' && row.item.card"
                    :text="row.item.card.stem"
                  />
                  <template v-else>Question {{ row.item.position + 1 }}</template>
                </span>
              </summary>
              <template v-if="row.item.kind === 'answered' && row.item.card">
                <ul class="mock-results-options">
                  <li
                    v-for="option in row.item.card.options"
                    :key="option.id"
                    class="mock-results-option"
                    :class="{
                      correct: option.id === row.item.card.correctOptionId,
                      selected: option.id === row.item.selectedOptionId,
                    }"
                  >
                    <p>
                      <RestrictedMarkdown :text="option.text" />
                      <span v-if="option.id === row.item.card.correctOptionId" class="tag"
                        >✓ Correct answer</span
                      >
                      <span v-if="option.id === row.item.selectedOptionId" class="tag">Your answer</span>
                    </p>
                    <p class="mock-results-explanation">
                      <RestrictedMarkdown :text="option.explanation" />
                    </p>
                  </li>
                </ul>
              </template>
              <p v-else-if="row.item.kind === 'answered'" class="mock-results-unanswered">
                This question changed after you answered it, so its text is not shown. Your answer still
                counts.
              </p>
              <p v-else-if="row.item.kind === 'withdrawn'" class="mock-results-unanswered">
                This question was withdrawn while you took the exam and is not counted.
              </p>
              <p v-else class="mock-results-unanswered">Not answered.</p>
            </details>
          </li>
        </ol>
      </MTabs>
    </section>
  </section>
</template>

<style scoped src="./mock-results.css"></style>
<style scoped>
.mock-results-reason {
  margin: 0.5rem 0 0;
  color: var(--surface-fg-muted);
}
</style>
