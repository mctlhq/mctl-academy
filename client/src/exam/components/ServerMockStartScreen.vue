<script setup lang="ts">
import { computed } from "vue";
import { RouterLink } from "vue-router";
import { MButton } from "@mctlhq/ui";
import type { AvailabilityState } from "../useMockAvailability";
import { expectedOverlap, mostQuestionsRepeat, type MockAvailability } from "../mockSession";
import type { MockRefusal } from "../useServerMockSession";

/**
 * The start screen of the server-backed mock (issue #710, A7, PR2b). Same layout and classes as MockStartScreen;
 * what differs is where the facts come from: the counts, the deficits and the disclosure are the server's answer
 * (`mock-availability`), never computed from the bundle on this device. A read that failed is an error with a
 * retry, never "not available".
 */
const props = defineProps<{
  courseTitle?: string;
  availability: AvailabilityState;
  /** The start was refused with these counts (the bank changed between the read and the start). */
  refusal: MockRefusal | null;
  busy: boolean;
  /** A start whose outcome is unknown: the same request is retried, never a second exam. */
  startUnconfirmed: boolean;
}>();
const emit = defineEmits<{ start: []; retryAvailability: []; retryStart: [] }>();

const ready = computed<MockAvailability | null>(() =>
  props.availability.status === "ready" ? props.availability.availability : null,
);

/** What is missing: the refusal of the start if there is one (it is the newer), else the availability's deficits. */
const missing = computed(() => {
  const a = ready.value;
  if (!a) return [];
  const deficits = props.refusal ? props.refusal.deficits : a.deficits;
  return deficits.map((d) => ({
    ...d,
    title: a.domains.find((x) => x.domainId === d.domainId)?.title ?? d.domainId,
  }));
});
const canStart = computed(() => ready.value?.available === true && props.refusal === null);
const inconsistent = computed(
  () =>
    !canStart.value &&
    missing.value.length === 0 &&
    (ready.value?.reason === "quota_mismatch" || props.refusal?.reason === "quota_mismatch"),
);

const share = (a: MockAvailability, need: number) =>
  a.questionCount > 0 ? Math.round((need / a.questionCount) * 100) : 0;
const repeats = computed(() => (ready.value ? mostQuestionsRepeat(ready.value) : false));
const overlap = computed(() => (ready.value ? Math.round(expectedOverlap(ready.value.domains)) : 0));
</script>

<template>
  <section v-if="availability.status === 'error'" class="mock-start" data-testid="mock-start-error">
    <h1>Mock exam</h1>
    <p role="alert">
      We could not check whether this course can offer a mock exam right now, so nothing was started. Nothing
      was changed.
    </p>
    <MButton type="button" data-testid="mock-availability-retry" @click="emit('retryAvailability')"
      >Try again</MButton
    >
  </section>

  <section v-else-if="!ready" class="mock-start" data-testid="mock-start-loading">
    <p role="status">Loading…</p>
  </section>

  <section v-else class="mock-start" data-testid="mock-start">
    <p v-if="courseTitle" class="mock-course" data-testid="mock-course">{{ courseTitle }}</p>
    <h1>Mock exam</h1>
    <template v-if="canStart">
      <p class="mock-start-lede">
        A timed run with this course's question mix. No feedback is shown until you submit or time runs out.
        <span v-if="ready.discloseBankSize" class="mock-start-bank">
          Drawn from a bank of <span data-testid="bank-size">{{ ready.bankSize }} questions</span>.
        </span>
      </p>
      <p
        v-if="ready.discloseBankSize && repeats"
        class="mock-start-disclosure"
        data-testid="mock-repeat-note"
      >
        Most questions repeat from one mock exam to the next: two mock exams of this course share about
        {{ overlap }} of {{ ready.questionCount }} questions on average.
      </p>
      <p class="mock-start-disclosure" data-testid="mock-not-proctored">
        This is self-study. It is not proctored, not an official exam and not a prediction of any result.
      </p>
    </template>
    <p v-else class="mock-start-lede" data-testid="mock-unavailable-lede">
      Practice is open now. A full mock exam opens once every domain has enough published questions for its
      share of the run.
    </p>

    <template v-if="canStart">
      <dl class="mock-start-facts">
        <div>
          <dt>Questions</dt>
          <dd>{{ ready.questionCount }}</dd>
        </div>
        <div>
          <dt>Time limit</dt>
          <dd>{{ ready.timeLimitMinutes }} minutes</dd>
        </div>
      </dl>

      <div class="mock-start-cta">
        <MButton
          v-if="!startUnconfirmed"
          type="button"
          class="mock-start-button"
          :disabled="busy"
          data-testid="mock-start-button"
          @click="emit('start')"
          >Start mock exam</MButton
        >
        <p v-else class="mock-start-resume" role="alert" data-testid="mock-start-unconfirmed">
          We could not confirm that the exam started. Trying again is safe.
          <MButton type="button" :disabled="busy" data-testid="mock-start-retry" @click="emit('retryStart')"
            >Try again</MButton
          >
        </p>
        <p class="mock-start-resume">An exam in progress resumes on any device where you sign in.</p>
      </div>
    </template>
    <div v-else class="mock-start-shortfall" data-testid="not-enough-content" role="status">
      <h2>Full mock not available for this course yet</h2>
      <p v-if="inconsistent">
        The mock exam of this course is being corrected and cannot be started right now. You can keep
        practicing.
      </p>
      <p v-else>
        Some domains do not have enough published questions for a full mock. You can keep practicing while the
        bank is reviewed and expanded.
      </p>
      <MButton :as="RouterLink" to="/practice">Continue practice</MButton>
      <details v-if="missing.length > 0">
        <summary>What is missing</summary>
        <ul>
          <li v-for="d in missing" :key="d.domainId">
            {{ d.title }}: {{ d.eligible }} available, {{ d.need }} needed
          </li>
        </ul>
      </details>
    </div>

    <section class="mock-start-domains" aria-labelledby="mock-start-domains-title">
      <h2 id="mock-start-domains-title">
        {{ canStart ? "Questions per domain" : "Target questions per domain" }}
      </h2>
      <p v-if="!canStart" class="mock-start-target-note" data-testid="mock-target-note">
        These counts are the mix a full mock will use. They are not a run you can start yet.
      </p>
      <ul>
        <li v-for="domain in ready.domains" :key="domain.domainId">
          <span class="domain-title">{{ domain.title }}</span>
          <span class="domain-count">
            {{ domain.need }}
            <span class="domain-share">· {{ share(ready, domain.need) }}%</span>
          </span>
        </li>
      </ul>
    </section>

    <section
      v-if="canStart"
      class="mock-start-how mock-start-how-wide"
      aria-labelledby="mock-start-how-title"
    >
      <h2 id="mock-start-how-title">How the mock exam works</h2>
      <p>
        Answer, change, clear, flag and revisit any of the {{ ready.questionCount }} questions before you
        submit. The server keeps the exam and its clock: a reload or another device shows the same questions,
        your answers and the time left. Results and explanations appear only after submission or when time
        runs out.
      </p>
    </section>
    <details v-if="canStart" class="mock-start-how mock-start-how-narrow">
      <summary>How the mock exam works</summary>
      <p>
        Answer, change, clear, flag and revisit any of the {{ ready.questionCount }} questions before you
        submit. The server keeps the exam and its clock: a reload or another device shows the same questions,
        your answers and the time left. Results and explanations appear only after submission or when time
        runs out.
      </p>
    </details>
  </section>
</template>

<style scoped src="./mock-start.css"></style>
