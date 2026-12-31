<script setup lang="ts">
import { onMounted, ref } from "vue";
import { RouterLink } from "vue-router";
import { MButton } from "@mctlhq/ui";
import type { ExamDataSource } from "../dataSource";
import type { MockConfig, Question } from "../types";
import { selectMockQuestions, type SelectMockResult } from "../selectMockQuestions";

const props = defineProps<{ dataSource: ExamDataSource; courseTitle?: string }>();
const emit = defineEmits<{
  start: [questions: Question[], timeLimitMinutes: number];
}>();

interface LoadedState {
  config: MockConfig;
  bankSize: number;
  selection: SelectMockResult;
}

const loaded = ref<LoadedState | null>(null);
const error = ref<string | null>(null);

async function load() {
  error.value = null;
  try {
    const [config, questions, bankSize] = await Promise.all([
      props.dataSource.getMockConfig(),
      props.dataSource.getQuestions(),
      props.dataSource.getBankSize(),
    ]);
    loaded.value = { config, bankSize, selection: selectMockQuestions(questions, config) };
  } catch {
    error.value = "Could not load the question bank.";
  }
}

onMounted(load);

/** Share of the mock taken by one domain, as a whole percentage. */
function share(config: MockConfig, mockQuestions: number): number {
  return config.questionCount > 0 ? Math.round((mockQuestions / config.questionCount) * 100) : 0;
}

function handleStart() {
  if (loaded.value && loaded.value.selection.ok) {
    emit("start", loaded.value.selection.questions, loaded.value.config.timeLimitMinutes);
  }
}
</script>

<template>
  <section v-if="error" class="mock-start" data-testid="mock-start-error">
    <h1>Mock exam</h1>
    <p role="alert">{{ error }}</p>
    <MButton type="button" @click="load">Retry</MButton>
  </section>

  <section v-else-if="!loaded" class="mock-start" data-testid="mock-start-loading">
    <p role="status">Loading…</p>
  </section>

  <section v-else class="mock-start" data-testid="mock-start">
    <p v-if="courseTitle" class="mock-course" data-testid="mock-course">{{ courseTitle }}</p>
    <h1>Mock exam</h1>
    <p v-if="loaded.selection.ok" class="mock-start-lede">
      A timed run with this course's question mix. No feedback is shown until you submit or time runs out.
      <span v-if="loaded.config.discloseBankSize" class="mock-start-bank">
        Drawn from a bank of <span data-testid="bank-size">{{ loaded.bankSize }} questions</span>.
      </span>
    </p>
    <p v-else class="mock-start-lede" data-testid="mock-unavailable-lede">
      Practice is open now. A full mock exam opens once every domain has enough published questions for its
      share of the run.
    </p>

    <template v-if="loaded.selection.ok">
      <dl class="mock-start-facts">
        <div>
          <dt>Questions</dt>
          <dd>{{ loaded.config.questionCount }}</dd>
        </div>
        <div>
          <dt>Time limit</dt>
          <dd>{{ loaded.config.timeLimitMinutes }} minutes</dd>
        </div>
      </dl>

      <div class="mock-start-cta">
        <MButton type="button" class="mock-start-button" @click="handleStart">Start mock exam</MButton>
        <p class="mock-start-resume">An exam in progress resumes in this browser tab.</p>
      </div>
    </template>
    <div v-else class="mock-start-shortfall" data-testid="not-enough-content" role="status">
      <h2>Full mock not available for this course yet</h2>
      <p>
        Some domains do not have enough published questions for a full mock. You can keep practicing while the
        bank is reviewed and expanded.
      </p>
      <MButton :as="RouterLink" to="/practice">Continue practice</MButton>
      <details>
        <summary>What is missing</summary>
        <ul>
          <li v-for="s in loaded.selection.shortfall" :key="s.domain">
            {{ loaded.config.domains.find((d) => d.id === s.domain)?.title ?? s.domain }}:
            {{ s.available }} available, {{ s.needed }} needed
          </li>
        </ul>
      </details>
    </div>

    <section class="mock-start-domains" aria-labelledby="mock-start-domains-title">
      <h2 id="mock-start-domains-title">
        {{ loaded.selection.ok ? "Questions per domain" : "Target questions per domain" }}
      </h2>
      <p v-if="!loaded.selection.ok" class="mock-start-target-note" data-testid="mock-target-note">
        These counts are the mix a full mock will use. They are not a run you can start yet.
      </p>
      <ul>
        <li v-for="domain in loaded.config.domains" :key="domain.id">
          <span class="domain-title">{{ domain.title }}</span>
          <span class="domain-count">
            {{ domain.mockQuestions }}
            <span class="domain-share">· {{ share(loaded.config, domain.mockQuestions) }}%</span>
          </span>
        </li>
      </ul>
    </section>

    <!-- A closed <details> does not render its content in current browsers,
         whatever CSS says, so desktop gets a plain section and only narrow
         screens get the disclosure. Exactly one is displayed at a time. -->
    <section
      v-if="loaded.selection.ok"
      class="mock-start-how mock-start-how-wide"
      aria-labelledby="mock-start-how-title"
    >
      <h2 id="mock-start-how-title">How the mock exam works</h2>
      <p>
        Answer, skip, revisit and change any of the {{ loaded.config.questionCount }} questions before you
        submit. Results and explanations appear only after submission or when time runs out.
      </p>
      <p v-if="loaded.config.discloseBankSize" class="mock-start-disclosure">
        A repeat mock exam may include questions you have already seen; it is not guaranteed to be entirely
        fresh.
      </p>
    </section>
    <details v-if="loaded.selection.ok" class="mock-start-how mock-start-how-narrow">
      <summary>How the mock exam works</summary>
      <p>
        Answer, skip, revisit and change any of the {{ loaded.config.questionCount }} questions before you
        submit. Results and explanations appear only after submission or when time runs out.
      </p>
      <p v-if="loaded.config.discloseBankSize">
        A repeat mock exam may include questions you have already seen; it is not guaranteed to be entirely
        fresh.
      </p>
    </details>
  </section>
</template>

<style scoped src="./mock-start.css"></style>
