<script setup lang="ts">
import { computed, inject, ref, shallowRef, watch, type Ref } from "vue";
import { RouterLink } from "vue-router";
import type { UserProfile } from "../types/user";
import { calculateProgressStats, studyPlan, type StudyPlanStep } from "../../../shared/progress.mjs";
import {
  clearsStarted,
  isCurrentAccountRead,
  isSyncEnabled,
  readAccountAttempts,
  type AccountRead,
} from "../services/progressStore";
import { questionsForCourse } from "../services/contentBundle";
import { domainTitlesFor, findCourse } from "../services/courseCatalog";

/**
 * The study plan of one course on the Progress page (#712): one step per
 * domain, computed from the attempts saved to the learner's account. The
 * numbers above it on that page come from the device log; nothing here does.
 *
 * It exists only for a signed-in learner and only while the server offers it.
 * A guest asks the server nothing.
 */
const props = defineProps<{ courseId: string | null }>();

const currentUser = inject<Ref<UserProfile | null>>("currentUser", ref(null));
const syncVersion = inject<Ref<number>>("syncVersion", ref(0));
const signedIn = computed(() => currentUser.value !== null && isSyncEnabled());

/** True only on a well-formed `studyPlan: true`; anything else, or no answer, hides the plan. */
async function isPlanOffered(): Promise<boolean> {
  try {
    const res = await fetch("/api/sign-in-options");
    if (!res.ok) return false;
    const body = (await res.json()) as { studyPlan?: unknown } | null;
    return body?.studyPlan === true;
  } catch {
    return false;
  }
}

const offered = ref(false);
const lastRead = shallowRef<AccountRead>({ status: "discarded" });
let reads = 0;

async function refresh() {
  if (!offered.value || !signedIn.value) return;
  const mine = ++reads;
  const result = await readAccountAttempts();
  // An older read that answers late must not replace a newer one.
  if (mine === reads) lastRead.value = result;
}

// The server is asked once per view whether it offers the plan. Every time the
// learner is signed in, a read follows; while the first question is still open
// that read does nothing, and the one after the answer covers it.
let asked = false;
watch(
  signedIn,
  async (isSignedIn) => {
    if (!isSignedIn) return;
    if (!asked) {
      asked = true;
      offered.value = await isPlanOffered();
    }
    await refresh();
  },
  { immediate: true },
);

// Read again when a sync has finished, since rows it was still uploading are
// saved by then, and when a clear starts: that read waits for the DELETE.
watch([syncVersion, clearsStarted], () => void refresh());

/** The read to show: none once the account or its history has moved on. */
const shown = computed(() => {
  const read = lastRead.value;
  return signedIn.value && isCurrentAccountRead(read) ? read : null;
});

const titles = computed(() => domainTitlesFor(props.courseId));
const steps = computed<StudyPlanStep[]>(() => {
  const read = shown.value;
  if (read?.status !== "read") return [];
  const domains = findCourse(props.courseId)?.mock.domains ?? [];
  const { domainProgress } = calculateProgressStats(questionsForCourse(props.courseId), read.attempts);
  return studyPlan(domainProgress, new Map(domains.map((d) => [d.id, d.weight])), domains);
});

function title(step: StudyPlanStep): string {
  return titles.value[step.domainId] ?? step.domainId;
}

function detail(step: StudyPlanStep): string {
  if (step.state === "no_published_questions") return "No published questions in this domain yet.";
  const solved = `${step.solved}/${step.published} solved`;
  if (step.state === "solved") return `${solved}.`;
  const mistakes = `${step.openMistakes} open ${step.openMistakes === 1 ? "mistake" : "mistakes"}`;
  return `${solved}, ${mistakes}, ${step.unseen} not answered.`;
}
</script>

<template>
  <section v-if="shown" class="study-plan" aria-labelledby="study-plan-title">
    <h2 id="study-plan-title">From attempts saved to your account</h2>
    <p>
      A study order for the domains of this course. It covers only attempts saved to your account, so it can
      differ from the numbers above, which come from this device.
    </p>
    <p v-if="shown.status === 'unavailable'" class="plan-notice plan-notice-bad" role="status">
      Plan unavailable: your saved attempts could not be read. Reload the page to try again.
    </p>
    <template v-else>
      <p v-if="shown.clearUnconfirmed" class="plan-notice plan-notice-bad" role="status">
        Clearing your history could not be confirmed on the server. This plan is computed from the attempts
        still saved to your account.
      </p>
      <ol class="plan-steps">
        <li
          v-for="step in steps"
          :key="step.domainId"
          class="plan-step"
          :data-domain="step.domainId"
          :data-state="step.state"
        >
          <h3>{{ title(step) }}</h3>
          <p class="plan-detail">{{ detail(step) }}</p>
          <p v-if="step.state === 'work'" class="plan-actions">
            <RouterLink
              v-if="step.next === 'review_mistakes'"
              to="/mistakes"
              :aria-label="`Review mistakes (${title(step)})`"
              >Review mistakes</RouterLink
            >
            <RouterLink
              :to="{ path: '/practice', query: { domain: step.domainId } }"
              :aria-label="`Practise this domain (${title(step)})`"
              >Practise this domain</RouterLink
            >
          </p>
        </li>
      </ol>
    </template>
  </section>
</template>

<style scoped>
.study-plan {
  max-width: 43rem;
  margin-top: 3rem;
  padding-top: 1.5rem;
  border-top: 1px solid var(--surface-line);
  overflow-wrap: anywhere;
}

.study-plan h2 {
  margin: 0 0 0.5rem;
  color: var(--surface-fg-subtle);
  font-family: var(--font-mono);
  font-size: var(--text-caption-size);
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.study-plan p {
  margin: 0 0 0.5rem;
  color: var(--surface-fg-muted);
  font-size: var(--text-caption-size);
}

.study-plan .plan-notice {
  padding: 0.75rem 1rem;
  border: 1px solid var(--surface-line);
  border-radius: var(--mctl-radius-md);
}

.study-plan .plan-notice-bad {
  border-color: var(--status-bad);
}

.plan-steps {
  display: grid;
  gap: 1.1rem;
  margin: 1rem 0 0;
  padding-left: 1.5rem;
}

.plan-step h3 {
  margin: 0 0 0.25rem;
  font-size: 0.9rem;
}

.study-plan .plan-actions {
  display: flex;
  flex-wrap: wrap;
  column-gap: 1.25rem;
  margin: 0;
}

.plan-actions a {
  display: inline-flex;
  align-items: center;
  min-height: 2.75rem;
  color: var(--accent-text);
  font-family: var(--font-mono);
  font-weight: 600;
  text-decoration: none;
}

.plan-actions a:hover,
.plan-actions a:focus-visible {
  text-decoration: underline;
}

@media (max-width: 560px) {
  .study-plan {
    margin-top: 1.5rem;
  }
}
</style>
