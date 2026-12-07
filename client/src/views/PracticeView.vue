<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, ref, type Ref } from "vue";
import { useRoute } from "vue-router";
import { practiceStorageKey } from "../practice/usePracticeSession";
import type { UserProfile } from "../types/user";
import PracticeContent from "../practice/PracticeContent.vue";
import ServerPractice from "../practice/ServerPractice.vue";
import PracticeCapabilityState from "../practice/PracticeCapabilityState.vue";
import {
  lastKnownWebPracticeCapability,
  peekWebPracticeCapability,
  readWebPracticeCapability,
  type WebPracticeCapability,
} from "../services/webPracticeCapability";
import { useCourseStore } from "../services/courseStore";
import { domainTitlesFor } from "../services/courseCatalog";
import { questionsForCourse } from "../services/contentBundle";
import { practiceHeadMeta } from "../seo/courseMeta.mjs";
import { applyHeadMeta, restoreHeadMeta, type SavedHeadDefaults } from "../seo/headTags";

// The same strings server/spa.mjs renders for /practice: canonical, og:url,
// description and the social title/description, restored on leaving.
const savedHeadDefaults: SavedHeadDefaults = new Map();

onMounted(() => {
  if (typeof document === "undefined") return;
  applyHeadMeta(practiceHeadMeta(), savedHeadDefaults);
});

onUnmounted(() => {
  if (typeof document === "undefined") return;
  restoreHeadMeta(savedHeadDefaults);
});

// Course scoping happens here, before a session exists: PracticeContent (and
// the session engine underneath it) only ever sees one course's questions.
const { currentCourseId } = useCourseStore();
const route = useRoute();
const user = inject<Ref<UserProfile | null>>("currentUser");
const mode = computed(() => (route.query.mode === "all" ? "all" : "remaining"));
const domain = computed(() => (typeof route.query.domain === "string" ? route.query.domain : ""));
const bundle = computed(() =>
  questionsForCourse(currentCourseId.value).filter((q) => !domain.value || q.domain === domain.value),
);
const domainLabel = computed(() =>
  domain.value ? (domainTitlesFor(currentCourseId.value)[domain.value] ?? domain.value) : "",
);
const sessionKey = computed(() =>
  practiceStorageKey(user?.value?.id ?? null, currentCourseId.value ?? "", mode.value, domain.value),
);

// The web practice sessions (issue #709, A6). A guest never reads the capability and never creates a session:
// the screen below is the device-local queue, as before. A signed-in learner learns the capability from the
// options the nav already reads (one request per page load, shared). An explicit boolean decides: flag off
// renders the very same PracticeContent as before, flag on renders the session-backed screen. Nothing
// interactive is rendered until that answer has returned (a body the nav already read is used at once, so the
// usual navigation shows no loading state): a remembered answer is never the first screen, because after a
// flag change it can be wrong, and a wrong first screen would start a session on a flag-off server or let a
// legacy answer reach /api/attempts on a flag-on one. A failed read is an error with a retry, never "off" -
// except that a browser whose last good answer was "off" shows the flag-off screen after the read FAILED, so a
// flag-off deployment's practice does not depend on that request succeeding. A remembered "on" is not used.
const signedInId = user?.value?.id ?? null;
/** What the screen shows for a finished read: a failed read falls back to the flag-off screen only after "off". */
function settled(status: WebPracticeCapability["status"]): WebPracticeCapability["status"] {
  return status === "unknown" && lastKnownWebPracticeCapability() === "off" ? "off" : status;
}
const peeked = signedInId ? peekWebPracticeCapability() : null;
const capability = ref<WebPracticeCapability["status"] | "loading">(
  !signedInId ? "off" : peeked ? settled(peeked.status) : "loading",
);
async function readCapability(force = false) {
  capability.value = "loading";
  capability.value = settled((await readWebPracticeCapability({ force })).status);
}
if (signedInId && !peeked) void readCapability();
</script>

<template>
  <PracticeContent
    v-if="capability === 'off'"
    :key="sessionKey"
    :storage-key="sessionKey"
    :mode="mode"
    :bundle="bundle"
    :domain-label="domainLabel"
    title="Practice"
  />
  <ServerPractice
    v-else-if="capability === 'on' && signedInId"
    :key="sessionKey"
    :course-id="currentCourseId ?? ''"
    :owner="signedInId"
    :page="{ filter: mode, domainId: domain || null }"
    :bundle="bundle"
    :domain-label="domainLabel"
    :mode="mode"
  />
  <PracticeCapabilityState
    v-else
    :state="capability === 'unknown' ? 'unknown' : 'loading'"
    @retry="readCapability(true)"
  />
</template>
