<script setup lang="ts">
import { computed, inject, ref, type Ref } from "vue";
import MockFlow from "../exam/components/MockFlow.vue";
import ServerMockFlow from "../exam/components/ServerMockFlow.vue";
import MockCapabilityState from "../exam/components/MockCapabilityState.vue";
import { StaticBundleDataSource } from "../exam/dataSource";
import { loadSession } from "../exam/persistence";
import { useCourseStore } from "../services/courseStore";
import type { UserProfile } from "../types/user";
import {
  lastKnownWebMockCapability,
  peekWebMockCapability,
  readWebMockCapability,
  type WebMockCapability,
} from "../services/webMockCapability";

// The mock draws from the selected course's bank and uses that course's own
// mock configuration. App.vue keys the routed view on the course id, so
// switching course abandons any in-progress mock rather than re-scoping it.
const { currentCourseId } = useCourseStore();
const dataSource = computed(() => new StaticBundleDataSource(currentCourseId.value));

// The web mock sessions (issue #710, A7, PR2b), decided exactly as the practice screen decides its sessions
// (issue #709, A6). A guest never reads the capability and never has a server mock: the screen below is the
// client mock, as before. A signed-in learner learns the capability from the options the nav already reads (one
// request per page load, shared). An explicit boolean decides: absent renders the very same client mock as
// before, `true` renders the server-backed mock. Nothing interactive is rendered until that answer has returned
// (a body the nav already read is used at once): a remembered answer is never the first screen, because after a
// flag change it can be wrong. A failed read is an error with a retry, never "off" - except that a browser whose
// last good answer was "off" shows the client mock after the read FAILED, so a deployment with the mock off does
// not depend on that request succeeding. A remembered "on" is not used.
const user = inject<Ref<UserProfile | null> | undefined>("currentUser", undefined);
const signedInId = user?.value?.id ?? null;
/** What the screen shows for a finished read: a failed read falls back to the client mock only after "off". */
function settled(status: WebMockCapability["status"]): WebMockCapability["status"] {
  return status === "unknown" && lastKnownWebMockCapability() === "off" ? "off" : status;
}
const peeked = signedInId ? peekWebMockCapability() : null;
const capability = ref<WebMockCapability["status"] | "loading">(
  !signedInId ? "off" : peeked ? settled(peeked.status) : "loading",
);
async function readCapability(force = false) {
  capability.value = "loading";
  capability.value = settled((await readWebMockCapability({ force })).status);
}
if (signedInId && !peeked) void readCapability();

// An in-progress client mock at the time of the switch finishes on the old path (design "Web switch"): the
// learner who started it in this browser session sees it again, whatever the capability says, and nothing is
// started on the server over it. The answer is taken once, when the view is made: the old flow then runs as it
// always did, and the next visit (no client mock left in progress) is the server-backed one. A finished client
// mock, kept for its results, does not hold the learner on the old path. When the learner leaves the results of
// the client mock for a new one ("start over"), the old path ends there: with the capability on, the next mock is
// the server-backed one, in this same visit, so that no new client-scored mock is started on a server that runs
// the mock sessions.
const finishOnOldPath = ref(
  signedInId ? loadSession(currentCourseId.value ?? "no-course")?.status === "in_progress" : false,
);
</script>

<template>
  <MockFlow
    v-if="capability === 'off' || (capability === 'on' && finishOnOldPath)"
    :data-source="dataSource"
    :course-id="currentCourseId ?? 'no-course'"
    @start-over="finishOnOldPath = false"
  />
  <ServerMockFlow
    v-else-if="capability === 'on' && signedInId"
    :course-id="currentCourseId ?? 'no-course'"
    :owner="signedInId"
  />
  <MockCapabilityState
    v-else
    :state="capability === 'unknown' ? 'unknown' : 'loading'"
    @retry="readCapability(true)"
  />
</template>
