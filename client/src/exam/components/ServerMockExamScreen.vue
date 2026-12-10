<script setup lang="ts">
/**
 * The in-progress screen of the server-backed mock (issue #710, A7, PR2b). Same layout and classes as
 * MockExamScreen. It renders the question's `id`/`text` and the learner's OWN selection and flag, nothing else:
 * the readers of the session copy only those fields, so no correctness, count of correct answers or explanation
 * can reach this screen before the exam is finalized, whatever a response carries.
 *
 * The time is the server's (see useServerMockSession.ts): this screen only shows the countdown it is given, and
 * when it ends the session asks the server, which decides.
 */
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { MButton } from "@mctlhq/ui";
import ConfirmDialog from "../../components/ConfirmDialog.vue";
import type { NoticeId } from "../../practice/sessionRecovery";
import type { ServerMockSession } from "../useServerMockSession";
import RestrictedMarkdown from "./RestrictedMarkdown.vue";
import { formatRemaining } from "./formatTime";

const props = defineProps<{ session: ServerMockSession; courseTitle?: string }>();

const snapshot = computed(() => props.session.snapshot.value!);
const total = computed(() => snapshot.value.items.length);
const position = computed(() => props.session.position.value);
const card = computed(() => props.session.cards.value.get(position.value) ?? null);
const entry = computed(() => snapshot.value.items[position.value]);
// An unanswered question that changed is withdrawn: it will not count. A question the learner ANSWERED while it was
// unchanged still counts (A7-D4) even after it changed: the server answers `withdrawn: false`, `answered: true` and
// no card for it. The two are told apart, because "it will not count" would be false for the second.
const unavailableCard = computed(() => props.session.unavailableCards.value.has(position.value));
const changedAnswered = computed(
  () => entry.value?.withdrawn !== true && unavailableCard.value && entry.value?.answered === true,
);
const withdrawn = computed(
  () => !changedAnswered.value && (entry.value?.withdrawn === true || unavailableCard.value),
);
const selected = computed(() => props.session.selectedAt(position.value));
const flagged = computed(() => props.session.flaggedAt(position.value));
const locked = computed(() => props.session.timeUp.value);
const remaining = computed(() => props.session.remainingMs.value);

const stemRef = ref<HTMLElement | null>(null);
const confirmingSubmit = ref(false);

// Up to 620px the navigator collapses into a disclosure, as in the client mock.
const NARROW_QUERY = "(max-width: 620px)";
const narrowMedia =
  typeof window !== "undefined" && window.matchMedia ? window.matchMedia(NARROW_QUERY) : null;
const narrow = ref(narrowMedia?.matches ?? false);
function onNarrowChange(e: MediaQueryListEvent) {
  narrow.value = e.matches;
}
onMounted(() => narrowMedia?.addEventListener("change", onNarrowChange));
onUnmounted(() => narrowMedia?.removeEventListener("change", onNarrowChange));
const navExpanded = ref(false);
const navOpen = computed(() => !narrow.value || navExpanded.value);
function onNavToggle(e: Event) {
  if (narrow.value) navExpanded.value = (e.target as HTMLDetailsElement).open;
}

function goTo(index: number, focusStem = true) {
  props.session.go(index);
  navExpanded.value = false;
  if (focusStem) void nextTick(() => stemRef.value?.focus());
}

// The visible timer changes every second and must not be a live region; a separate polite region speaks only
// when a milestone is crossed.
const MILESTONES_MINUTES = [10, 5, 1];
const timeAnnouncement = ref("");
watch(remaining, (now, before) => {
  if (before === null || now === null) return;
  for (const minutes of MILESTONES_MINUTES) {
    const mark = minutes * 60_000;
    if (before > mark && now <= mark) {
      timeAnnouncement.value = `${minutes} minute${minutes === 1 ? "" : "s"} remaining`;
    }
  }
});

const answered = computed(() => props.session.answeredCount.value);
const unanswered = computed(() => props.session.unansweredCount.value);

function goSubmit() {
  if (unanswered.value > 0) {
    confirmingSubmit.value = true;
    return;
  }
  props.session.finish();
}
function confirmSubmit() {
  confirmingSubmit.value = false;
  props.session.finish();
}
function returnToFirstUnanswered() {
  confirmingSubmit.value = false;
  const index = snapshot.value.items.findIndex(
    (i) => props.session.selectedAt(i.position) === null && !i.withdrawn,
  );
  if (index >= 0) goTo(index);
}

const NOTICES: Partial<Record<NoticeId, string>> = {
  session_moved:
    "This exam moved on in another tab or on another device. You are looking at where it stands now, and your last change was not applied.",
  question_changed:
    "This question changed while you were looking at it, so your last change was not applied. Here is where the exam stands now.",
  key_conflict: "That action could not be completed as sent, so the exam was read again.",
};
const noticeText = computed(() =>
  props.session.notice.value ? (NOTICES[props.session.notice.value] ?? "") : "",
);
</script>

<template>
  <section class="mock-exam" data-testid="mock-exam">
    <h1 class="sr-only">Mock exam – question {{ position + 1 }} of {{ total }}</h1>
    <p v-if="courseTitle" class="mock-exam-course" data-testid="mock-course">
      {{ courseTitle }} <span class="mock-exam-course-sep" aria-hidden="true">/</span> Mock exam
    </p>
    <header class="mock-exam-header">
      <span class="mock-exam-timer" data-testid="timer">
        <span class="sr-only">Time remaining: </span
        >{{ remaining === null ? "--:--" : formatRemaining(remaining) }}
      </span>
      <span class="mock-exam-position">Question {{ position + 1 }} of {{ total }}</span>
      <span class="mock-exam-answered">{{ answered }} answered</span>
    </header>
    <p class="sr-only" aria-live="polite" aria-atomic="true">{{ timeAnnouncement }}</p>

    <p v-if="noticeText" class="mock-exam-notice" role="status" data-testid="mock-notice">
      {{ noticeText }}
      <button type="button" class="mock-exam-link" @click="session.dismissNotice()">Dismiss</button>
    </p>
    <p v-if="session.timeUp.value" class="mock-exam-notice" role="status" data-testid="mock-time-up">
      Time is up. Checking with the server, which decides when the exam ends.
      <button
        v-if="session.expiryCheckFailed.value"
        type="button"
        class="mock-exam-link"
        data-testid="mock-expiry-retry"
        @click="session.retry()"
      >
        Try again
      </button>
    </p>
    <p v-if="session.unconfirmed.value" class="mock-exam-notice" role="alert" data-testid="mock-unconfirmed">
      We could not confirm your last change, so it may or may not have been recorded. Trying again is safe.
      <button
        type="button"
        class="mock-exam-link"
        :disabled="session.busy.value"
        data-testid="mock-retry"
        @click="session.retry()"
      >
        Try again
      </button>
    </p>

    <details class="mock-exam-nav-panel" :open="navOpen" @toggle="onNavToggle">
      <summary class="mock-exam-nav-summary" data-testid="mock-nav-summary">
        Question {{ position + 1 }} of {{ total }}
      </summary>
      <nav class="mock-exam-nav" aria-label="Question navigator">
        <button
          v-for="item in snapshot.items"
          :key="item.position"
          type="button"
          class="mock-exam-nav-item"
          :class="{
            answered: session.selectedAt(item.position) !== null,
            unanswered: session.selectedAt(item.position) === null,
            flagged: session.flaggedAt(item.position),
            current: item.position === position,
          }"
          :aria-current="item.position === position ? 'step' : undefined"
          :aria-label="`Question ${item.position + 1}${session.selectedAt(item.position) !== null ? ', answered' : ', unanswered'}${session.flaggedAt(item.position) ? ', flagged' : ''}${item.withdrawn ? ', no longer available' : ''}`"
          @click="goTo(item.position)"
        >
          <span
            v-if="session.selectedAt(item.position) !== null"
            class="mock-exam-nav-check"
            aria-hidden="true"
            >✓</span
          >{{ item.position + 1
          }}<span v-if="session.flaggedAt(item.position)" class="mock-exam-nav-flag" aria-hidden="true"
            >⚑</span
          >
        </button>
      </nav>
    </details>

    <article class="mock-exam-question">
      <template v-if="card && !withdrawn && !changedAnswered">
        <p ref="stemRef" class="mock-exam-stem" tabindex="-1">
          <RestrictedMarkdown :text="card.stem" />
        </p>
        <fieldset class="mock-exam-options" :disabled="locked">
          <legend class="sr-only">Options</legend>
          <label v-for="option in card.options" :key="option.id" class="mock-exam-option">
            <input
              type="radio"
              :name="`question-${card.questionId}`"
              :value="option.id"
              :checked="selected === option.id"
              @change="session.answer(option.id)"
            />
            <RestrictedMarkdown :text="option.text" />
          </label>
        </fieldset>
      </template>
      <p
        v-else-if="changedAnswered"
        ref="stemRef"
        class="mock-exam-stem"
        tabindex="-1"
        data-testid="mock-changed"
      >
        This question changed after you answered it, so it can no longer be shown. Your answer is kept and
        still counts.
      </p>
      <p
        v-else-if="withdrawn"
        ref="stemRef"
        class="mock-exam-stem"
        tabindex="-1"
        data-testid="mock-withdrawn"
      >
        This question is no longer available. It will not count towards your result.
      </p>
      <div v-else-if="session.cardError.value" ref="stemRef" tabindex="-1" data-testid="mock-card-error">
        <p role="alert">We could not load this question. Nothing was changed.</p>
        <MButton type="button" data-testid="mock-card-retry" @click="session.retryCard()">Try again</MButton>
      </div>
      <p v-else ref="stemRef" role="status" tabindex="-1" data-testid="mock-card-loading">
        Loading the question…
      </p>
    </article>

    <footer class="mock-exam-footer">
      <MButton variant="ghost" class="mock-exam-step" :disabled="position === 0" @click="goTo(position - 1)">
        Previous
      </MButton>
      <MButton
        class="mock-exam-step mock-exam-next"
        :disabled="position === total - 1"
        @click="goTo(position + 1)"
      >
        Next
      </MButton>
      <MButton
        variant="ghost"
        class="mock-exam-step"
        :disabled="!card || withdrawn || changedAnswered || locked"
        data-testid="mock-flag"
        :aria-pressed="flagged"
        @click="session.toggleFlag()"
      >
        {{ flagged ? "Remove flag" : "Flag for review" }}
      </MButton>
      <MButton
        v-if="selected !== null && !changedAnswered"
        variant="ghost"
        class="mock-exam-step"
        :disabled="locked"
        data-testid="mock-clear"
        @click="session.clear()"
      >
        Clear answer
      </MButton>
      <MButton variant="ghost" class="mock-exam-submit" :disabled="locked" @click="goSubmit"
        >Submit exam</MButton
      >
    </footer>

    <ConfirmDialog
      :open="confirmingSubmit"
      title="Submit the exam?"
      confirm-label="Submit anyway"
      cancel-label="Keep going"
      @confirm="confirmSubmit"
      @cancel="confirmingSubmit = false"
    >
      <div data-testid="submit-confirm">
        <p>
          {{ answered }} of {{ total }} answered; {{ unanswered }} question{{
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
<style scoped>
.mock-exam-notice {
  margin: 0.5rem 0;
  padding: 0.75rem 1rem;
  border: 1px solid var(--surface-line-strong);
  border-radius: var(--mctl-radius-md, 6px);
  background: var(--surface-card);
  color: var(--surface-fg);
  font-size: var(--text-caption-size);
}

.mock-exam-link {
  min-height: 2.75rem;
  margin-left: 0.5rem;
  padding: 0 0.25rem;
  border: 0;
  background: none;
  color: var(--accent-text);
  text-decoration: underline;
  cursor: pointer;
}

.mock-exam-nav-item.flagged {
  border-color: var(--surface-line-strong);
}

.mock-exam-nav-flag {
  color: var(--surface-fg-muted);
}

.mock-exam-footer {
  flex-wrap: wrap;
}

@media (max-width: 620px) {
  .mock-exam-footer {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
