<script setup lang="ts">
import { computed, nextTick, watch } from "vue";
import { RouterLink } from "vue-router";
import { MButton } from "@mctlhq/ui";
import { findCourse } from "../../services/courseCatalog";
import { questionsForCourse } from "../../services/contentBundle";
import { useServerMockSession } from "../useServerMockSession";
import ServerMockStart from "./ServerMockStart.vue";
import ServerMockExamScreen from "./ServerMockExamScreen.vue";
import ServerMockResultsScreen from "./ServerMockResultsScreen.vue";

/**
 * The mock exam of a signed-in learner while the server runs the mock sessions (issue #710, A7, PR2b): the same
 * three screens as the client mock, over a session the server holds. It owns every state around them: loading,
 * an error with a retry (never the client mock: A6-D5), a session that no longer exists, a signed-out learner,
 * the daily limit. MockView decides, from the capability, whether this or the client mock is shown.
 */
const props = defineProps<{ courseId: string; owner: string }>();

const byQuestion = new Map(questionsForCourse(props.courseId).map((q) => [q.id, q.domain]));
const session = useServerMockSession({
  courseId: props.courseId,
  owner: props.owner,
  domainOf: (id) => byQuestion.get(id),
});
const { phase } = session;
const courseTitle = computed(() => findCourse(props.courseId)?.title ?? "");

watch(phase, async () => {
  await nextTick();
  window.scrollTo({ top: 0, behavior: "auto" });
});
</script>

<template>
  <section v-if="phase === 'loading'" class="mock-pending" data-testid="mock-loading">
    <h1>Mock exam</h1>
    <p role="status" aria-live="polite">Loading your mock exam…</p>
  </section>

  <section v-else-if="phase === 'error'" class="mock-pending" data-testid="mock-error">
    <h1>Mock exam</h1>
    <p role="alert">
      We could not reach your mock exam, so we cannot tell where it stands. Nothing on this screen has changed
      and no answer was lost.
    </p>
    <MButton
      type="button"
      :disabled="session.busy.value"
      data-testid="mock-retry-load"
      @click="session.retry()"
      >Try again</MButton
    >
  </section>

  <section v-else-if="phase === 'failed'" class="mock-pending" data-testid="mock-failed">
    <h1>Mock exam</h1>
    <p role="alert">This request could not be completed. Reload the page to continue.</p>
    <MButton type="button" data-testid="mock-reload" @click="session.reload()">Try again</MButton>
  </section>

  <section v-else-if="phase === 'signed_out'" class="mock-pending" data-testid="mock-signed-out">
    <h1>Mock exam</h1>
    <p role="alert">You are signed out. Sign in again to continue your mock exam.</p>
  </section>

  <section v-else-if="phase === 'gone'" class="mock-pending" data-testid="mock-gone">
    <h1>Mock exam</h1>
    <p role="status">
      This mock exam no longer exists, for example because the history was cleared or the account was changed
      elsewhere. Nothing was recorded for it.
    </p>
    <MButton type="button" data-testid="mock-gone-start" @click="session.startOver()"
      >Back to the start</MButton
    >
  </section>

  <section v-else-if="phase === 'limit'" class="mock-pending" data-testid="mock-limit">
    <h1>Mock exam</h1>
    <p role="status">
      You have reached today's limit of new practice sessions or questions. It resets at midnight UTC. Your
      progress is saved.
    </p>
    <MButton :as="RouterLink" to="/practice">Continue practice</MButton>
  </section>

  <ServerMockStart
    v-else-if="phase === 'idle'"
    :course-id="courseId"
    :course-title="courseTitle"
    :session="session"
  />

  <ServerMockExamScreen v-else-if="phase === 'active'" :session="session" :course-title="courseTitle" />

  <ServerMockResultsScreen
    v-else
    :results="session.results.value"
    :course-id="courseId"
    :reason="session.snapshot.value?.finishedReason"
    @restart="session.startOver()"
    @retry="session.retryResults()"
  />
</template>

<style scoped>
.mock-pending {
  width: min(100%, 40rem);
  margin: 0 auto;
}
</style>
