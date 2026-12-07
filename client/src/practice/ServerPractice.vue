<script setup lang="ts">
import { computed } from "vue";
import { RouterLink } from "vue-router";
import { MButton } from "@mctlhq/ui";
import PracticeContent from "./PracticeContent.vue";
import { SESSION_SIZE, useServerPracticeSession, type PagePractice } from "./useServerPracticeSession";
import { questionsForCourse, type BundleQuestion } from "../services/contentBundle";
import { selectMockQuestions } from "../exam/selectMockQuestions";
import { findCourse } from "../services/courseCatalog";
import type { FinishedReason, NoticeId } from "./sessionRecovery";

/**
 * The web practice screen over a server session (issue #709, A6), shown only while the web practice sessions are
 * on and a learner is signed in. It owns every state around the question card: loading, an error with a retry
 * (never a local queue: A6-D5), the replace notice (A6-D8), the end of a session with "start next" (A6-D2), the
 * empty and limit states, a session that no longer exists, and the notices of the recovery table. The card
 * itself is PracticeContent, driven by the session engine.
 */
const props = defineProps<{
  courseId: string;
  owner: string;
  page: PagePractice;
  bundle: readonly BundleQuestion[];
  domainLabel: string;
  mode: "all" | "remaining";
}>();

const byQuestion = new Map(questionsForCourse(props.courseId).map((q) => [q.id, q.domain]));
const session = useServerPracticeSession({
  courseId: props.courseId,
  owner: props.owner,
  page: props.page,
  domainOf: (id) => byQuestion.get(id),
});
const { phase, snapshot, notice, unconfirmed, busy, replaceTarget } = session;

const mockReady = computed(() => {
  const course = findCourse(props.courseId);
  return course ? selectMockQuestions(questionsForCourse(course.id), course.mock, () => 0).ok : false;
});

const NOTICES: Partial<Record<NoticeId, string>> = {
  session_moved:
    "This session moved on in another tab or on another device. You are looking at where it stands now, and your last choice was not applied.",
  question_changed:
    "This question changed while you were looking at it, so your last choice was not applied. Here is where the session stands now.",
  key_conflict: "That action could not be completed as sent, so the session was read again.",
};
const noticeText = computed(() => (notice.value ? (NOTICES[notice.value] ?? "") : ""));

const FINISHED: Record<FinishedReason, { title: string; lead: string }> = {
  completed: { title: "Session complete", lead: "" },
  ended_by_learner: { title: "Session ended", lead: "This session was ended." },
  content_unavailable: {
    title: "Session ended",
    lead: "The questions left in this session are no longer available.",
  },
  replaced: {
    title: "Session replaced",
    lead: "This session was replaced from another tab or device.",
  },
  expired: { title: "Session expired", lead: "This session was idle for 30 days and has expired." },
};
const finished = computed(() => FINISHED[snapshot.value?.finishedReason ?? "completed"]);
const answeredOfTotal = computed(() => snapshot.value?.counts ?? null);
const startNextLabel = computed(() =>
  props.page.filter === "all" ? "Repeat all again" : `Start next ${SESSION_SIZE}`,
);
const selectionLabel = computed(() =>
  [props.page.filter === "all" ? "Repeat all" : "Practice", props.domainLabel].filter(Boolean).join(" / "),
);
</script>

<template>
  <section
    v-if="phase === 'loading'"
    class="practice practice-empty practice-card"
    data-testid="session-loading"
  >
    <h1>Practice</h1>
    <p role="status" aria-live="polite">Loading your practice session…</p>
  </section>

  <section
    v-else-if="phase === 'error'"
    class="practice practice-empty practice-card"
    data-testid="session-error"
  >
    <h1>Practice</h1>
    <p role="alert">
      We could not reach your practice session, so we cannot tell where it stands. Nothing on this screen has
      changed and no answer was lost.
    </p>
    <div class="completion-actions">
      <MButton type="button" :disabled="busy" data-testid="session-retry" @click="session.retry()"
        >Try again</MButton
      >
    </div>
  </section>

  <section
    v-else-if="phase === 'failed'"
    class="practice practice-empty practice-card"
    data-testid="session-failed"
  >
    <h1>Practice</h1>
    <p role="alert">This request could not be completed. Reload the page to continue your session.</p>
    <div class="completion-actions">
      <MButton type="button" :disabled="busy" data-testid="session-retry" @click="session.openCurrent()"
        >Try again</MButton
      >
    </div>
  </section>

  <section
    v-else-if="phase === 'signed_out'"
    class="practice practice-empty practice-card"
    data-testid="session-signed-out"
  >
    <h1>Practice</h1>
    <p role="alert">You are signed out. Sign in again to continue your practice session.</p>
  </section>

  <section
    v-else-if="phase === 'gone'"
    class="practice practice-empty practice-card"
    data-testid="session-gone"
  >
    <h1>Practice</h1>
    <p role="status">
      This practice session no longer exists, for example because the history was cleared or the account was
      changed elsewhere. Nothing was recorded for it.
    </p>
    <div class="completion-actions">
      <MButton type="button" :disabled="busy" data-testid="session-start" @click="session.startNext()"
        >Start a new session</MButton
      >
    </div>
  </section>

  <section
    v-else-if="phase === 'replace' && replaceTarget"
    class="practice practice-empty practice-card"
    data-testid="session-replace"
  >
    <h1>Switch practice selection?</h1>
    <p>
      A practice session is already in progress in this course ({{ replaceTarget.counts.answered }} of
      {{ replaceTarget.counts.total }} answered). Starting "{{ selectionLabel }}" ends the active session.
    </p>
    <p class="queue-note">
      Parallel queues per filter and per domain are no longer kept: there is one practice session per course.
      Your answers so far stay in your progress.
    </p>
    <div class="completion-actions">
      <MButton
        type="button"
        :disabled="busy"
        data-testid="session-replace-confirm"
        @click="session.confirmReplace()"
        >End it and start this selection</MButton
      >
      <MButton
        type="button"
        variant="ghost"
        :disabled="busy"
        data-testid="session-replace-cancel"
        @click="session.keepActive()"
        >Continue the active session</MButton
      >
    </div>
  </section>

  <section
    v-else-if="phase === 'empty'"
    class="practice practice-empty practice-card"
    data-testid="session-empty"
  >
    <h1>Practice</h1>
    <p>No questions are waiting in this selection.</p>
    <p class="queue-note">
      Practice shows unsolved questions first. Repeat all goes through every question again; solved ones stay
      solved.
    </p>
    <div class="completion-actions">
      <MButton :as="RouterLink" to="/practice?mode=all" variant="primary">Repeat all</MButton>
      <MButton v-if="mockReady" :as="RouterLink" to="/mock" variant="ghost">Mock exam</MButton>
    </div>
  </section>

  <section
    v-else-if="phase === 'limit'"
    class="practice practice-empty practice-card"
    data-testid="session-limit"
  >
    <h1>Practice</h1>
    <p role="status">
      You have reached today's limit of new practice sessions or questions. It resets at midnight UTC. Your
      progress is saved.
    </p>
  </section>

  <section
    v-else-if="phase === 'blocked'"
    class="practice practice-empty practice-card"
    data-testid="session-blocked"
  >
    <h1>Practice</h1>
    <p>The questions left in this session are no longer available.</p>
    <div class="completion-actions">
      <MButton
        type="button"
        :disabled="busy || unconfirmed"
        data-testid="session-end"
        @click="session.endSession()"
        >End session</MButton
      >
    </div>
    <p v-if="unconfirmed" role="alert" data-testid="session-unconfirmed">
      We could not confirm that. Nothing is lost.
      <MButton type="button" :disabled="busy" data-testid="session-retry" @click="session.retry()"
        >Try again</MButton
      >
    </p>
  </section>

  <section
    v-else-if="phase === 'terminal'"
    class="practice practice-summary practice-card"
    data-testid="session-terminal"
  >
    <h1>{{ finished.title }}</h1>
    <p v-if="finished.lead">{{ finished.lead }}</p>
    <template v-if="answeredOfTotal">
      <p class="score">{{ answeredOfTotal.correct }} / {{ answeredOfTotal.answered }} correct on first try</p>
      <p class="meta">
        {{ answeredOfTotal.answered }} questions answered; {{ answeredOfTotal.skipped }} skipped.
      </p>
    </template>
    <p v-if="unconfirmed" role="alert" data-testid="session-unconfirmed">
      We could not confirm that. Nothing is lost.
      <MButton type="button" :disabled="busy" data-testid="session-retry" @click="session.retry()"
        >Try again</MButton
      >
    </p>
    <div class="completion-actions">
      <MButton
        v-if="snapshot?.finishedReason === 'replaced'"
        type="button"
        :disabled="busy"
        data-testid="session-open-current"
        @click="session.openCurrent()"
        >Open current session</MButton
      >
      <MButton
        v-else
        type="button"
        :disabled="busy || unconfirmed"
        data-testid="session-start-next"
        @click="session.startNext()"
        >{{ startNextLabel }}</MButton
      >
      <MButton v-if="page.filter !== 'all'" :as="RouterLink" to="/practice?mode=all" variant="ghost"
        >Repeat all</MButton
      >
      <MButton v-if="mockReady" :as="RouterLink" to="/mock" variant="ghost">Mock exam</MButton>
    </div>
  </section>

  <template v-else>
    <p v-if="noticeText" class="practice-notice" role="status" data-testid="session-notice">
      {{ noticeText }}
      <button type="button" class="notice-dismiss" @click="session.dismissNotice()">Dismiss</button>
    </p>
    <p v-if="unconfirmed" class="practice-notice" role="alert" data-testid="session-unconfirmed">
      We could not confirm your last action, so it may or may not have been recorded. Trying again is safe.
      <button
        type="button"
        class="notice-dismiss"
        :disabled="busy"
        data-testid="session-retry"
        @click="session.retry()"
      >
        Try again
      </button>
    </p>
    <PracticeContent
      :session="session"
      :bundle="bundle"
      :mode="mode"
      :domain-label="domainLabel"
      title="Practice"
    />
  </template>
</template>

<style scoped>
.practice-card {
  margin-top: 1rem;
  padding: clamp(1.25rem, 4vw, 2rem);
  border: 1px solid var(--surface-line);
  border-radius: var(--mctl-radius-lg);
  background: var(--surface-elevated);
}
.practice-card h1 {
  margin-top: 0;
}
.practice {
  width: min(100%, 43rem);
  margin: 0 auto;
}
.completion-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.75rem;
  margin-top: 1.25rem;
}
.queue-note {
  font-size: 0.9rem;
}
.practice-notice {
  width: min(100%, 43rem);
  margin: 1rem auto 0;
  padding: 0.75rem 1rem;
  border: 1px solid var(--surface-line-strong);
  border-radius: var(--mctl-radius-md);
  background: var(--surface-card);
  color: var(--surface-fg);
  font-size: var(--text-caption-size);
}
.notice-dismiss {
  margin-left: 0.5rem;
  min-height: 2.75rem;
  background: none;
  border: 0;
  color: var(--accent-text);
  text-decoration: underline;
  cursor: pointer;
}
</style>
