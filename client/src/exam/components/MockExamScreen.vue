<script setup lang="ts">
/**
 * The in-progress exam screen. Deliberately renders only `id`/`text` from
 * each option -- never `correct` or `explanation` -- so deferred feedback
 * cannot leak through this component regardless of what the session object
 * carries (see requirements.md's "SHALL NOT reveal" acceptance criterion).
 */
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { MButton } from "@mctlhq/ui";
import ConfirmDialog from "../../components/ConfirmDialog.vue";
import type { ExamSessionState } from "../session";
import { remainingMs, unansweredCount } from "../session";
import RestrictedMarkdown from "./RestrictedMarkdown.vue";
import { formatRemaining } from "./formatTime";

const props = defineProps<{ session: ExamSessionState; initialIndex?: number; courseTitle?: string }>();
const emit = defineEmits<{
  answer: [questionId: string, optionId: string];
  submit: [];
  timeExpired: [];
  navigate: [index: number];
}>();

const lastIndex = computed(() => props.session.questions.length - 1);
const currentIndex = ref(Math.min(Math.max(props.initialIndex ?? 0, 0), Math.max(lastIndex.value, 0)));
const stemRef = ref<HTMLElement | null>(null);

// The position is reported up so a reload resumes on the same question, and
// focus moves to the new stem so screen-reader and keyboard users hear the
// question rather than staying on the control they pressed.
function goTo(index: number, focusStem = true) {
  currentIndex.value = Math.min(Math.max(index, 0), lastIndex.value);
  emit("navigate", currentIndex.value);
  // A picked question closes the phone navigator so the question is in view.
  navExpanded.value = false;
  if (focusStem) void nextTick(() => stemRef.value?.focus());
}

// Up to 620px the 30-button navigator collapses into a disclosure: on a
// phone it otherwise pushes the question below the fold. Wider screens keep
// it open with no summary. A closed <details> hides its content whatever CSS
// says, so the open state is driven from here, not from a media query alone.
const NARROW_QUERY = "(max-width: 620px)";
const narrowMedia =
  typeof window !== "undefined" && window.matchMedia ? window.matchMedia(NARROW_QUERY) : null;
const narrow = ref(narrowMedia?.matches ?? false);
const navExpanded = ref(false);
const navOpen = computed(() => !narrow.value || navExpanded.value);
function onNarrowChange(e: MediaQueryListEvent) {
  narrow.value = e.matches;
}
function onNavToggle(e: Event) {
  if (narrow.value) navExpanded.value = (e.target as HTMLDetailsElement).open;
}
const now = ref(Date.now());
const confirmingSubmit = ref(false);

let interval: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  interval = setInterval(() => {
    now.value = Date.now();
  }, 250);
  narrowMedia?.addEventListener("change", onNarrowChange);
});
onUnmounted(() => {
  clearInterval(interval);
  narrowMedia?.removeEventListener("change", onNarrowChange);
});

const remaining = computed(() => remainingMs(props.session, now.value));

watch(remaining, () => {
  if (props.session.status === "in_progress" && remaining.value <= 0) {
    emit("timeExpired");
  }
});

// The visible timer changes every second and must not be a live region (it
// would interrupt the learner constantly). A separate polite region speaks
// only when a milestone is crossed.
const MILESTONES_MINUTES = [10, 5, 1];
const timeAnnouncement = ref("");
watch(remaining, (now, before) => {
  if (before === undefined) return;
  for (const minutes of MILESTONES_MINUTES) {
    const mark = minutes * 60_000;
    if (before > mark && now <= mark) {
      timeAnnouncement.value = `${minutes} minute${minutes === 1 ? "" : "s"} remaining`;
    }
  }
});

const question = computed(() => props.session.questions[currentIndex.value]);
const selectedOptionId = computed(() => props.session.answers[question.value.id]);
const unanswered = computed(() => unansweredCount(props.session));
const answered = computed(() => props.session.questions.length - unanswered.value);

function goSubmit() {
  if (unanswered.value > 0) {
    confirmingSubmit.value = true;
    return;
  }
  emit("submit");
}

function returnToFirstUnanswered() {
  confirmingSubmit.value = false;
  const index = props.session.questions.findIndex((q) => props.session.answers[q.id] === undefined);
  if (index >= 0) goTo(index);
}
</script>

<template>
  <section class="mock-exam" data-testid="mock-exam">
    <h1 class="sr-only">Mock exam – question {{ currentIndex + 1 }} of {{ session.questions.length }}</h1>
    <p v-if="courseTitle" class="mock-exam-course" data-testid="mock-course">
      {{ courseTitle }} <span class="mock-exam-course-sep" aria-hidden="true">/</span> Mock exam
    </p>
    <header class="mock-exam-header">
      <span class="mock-exam-timer" data-testid="timer">
        <span class="sr-only">Time remaining: </span>{{ formatRemaining(remaining) }}
      </span>
      <span class="mock-exam-position"
        >Question {{ currentIndex + 1 }} of {{ session.questions.length }}</span
      >
      <span class="mock-exam-answered">{{ answered }} answered</span>
    </header>
    <p class="sr-only" aria-live="polite" aria-atomic="true">{{ timeAnnouncement }}</p>

    <details class="mock-exam-nav-panel" :open="navOpen" @toggle="onNavToggle">
      <summary class="mock-exam-nav-summary" data-testid="mock-nav-summary">
        Question {{ currentIndex + 1 }} of {{ session.questions.length }}
      </summary>
      <nav class="mock-exam-nav" aria-label="Question navigator">
        <button
          v-for="(q, index) in session.questions"
          :key="q.id"
          type="button"
          class="mock-exam-nav-item"
          :class="{
            answered: session.answers[q.id] !== undefined,
            unanswered: session.answers[q.id] === undefined,
            current: index === currentIndex,
          }"
          :aria-current="index === currentIndex ? 'step' : undefined"
          :aria-label="`Question ${index + 1}${session.answers[q.id] !== undefined ? ', answered' : ', unanswered'}`"
          @click="goTo(index)"
        >
          <span v-if="session.answers[q.id] !== undefined" class="mock-exam-nav-check" aria-hidden="true"
            >✓</span
          >{{ index + 1 }}
        </button>
      </nav>
    </details>

    <article class="mock-exam-question">
      <p ref="stemRef" class="mock-exam-stem" tabindex="-1">
        <RestrictedMarkdown :text="question.stem" />
      </p>
      <fieldset class="mock-exam-options">
        <legend class="sr-only">Options</legend>
        <label v-for="option in question.options" :key="option.id" class="mock-exam-option">
          <input
            type="radio"
            :name="`question-${question.id}`"
            :value="option.id"
            :checked="selectedOptionId === option.id"
            @change="emit('answer', question.id, option.id)"
          />
          <RestrictedMarkdown :text="option.text" />
        </label>
      </fieldset>
    </article>

    <footer class="mock-exam-footer">
      <MButton
        variant="ghost"
        class="mock-exam-step"
        :disabled="currentIndex === 0"
        @click="goTo(currentIndex - 1)"
      >
        Previous
      </MButton>
      <MButton
        class="mock-exam-step mock-exam-next"
        :disabled="currentIndex === lastIndex"
        @click="goTo(currentIndex + 1)"
      >
        Next
      </MButton>
      <MButton variant="ghost" class="mock-exam-submit" @click="goSubmit">Submit exam</MButton>
    </footer>

    <ConfirmDialog
      :open="confirmingSubmit"
      title="Submit the exam?"
      confirm-label="Submit anyway"
      cancel-label="Keep going"
      @confirm="emit('submit')"
      @cancel="confirmingSubmit = false"
    >
      <div data-testid="submit-confirm">
        <p>
          {{ answered }} of {{ session.questions.length }} answered; {{ unanswered }} question{{
            unanswered === 1 ? " is" : "s are"
          }}
          still unanswered and will count as incorrect.
        </p>
        <MButton variant="ghost" class="mock-exam-return" @click="returnToFirstUnanswered">
          Return to first unanswered
        </MButton>
      </div>
    </ConfirmDialog>
  </section>
</template>

<style scoped src="./mock-exam.css"></style>
