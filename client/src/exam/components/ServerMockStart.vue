<script setup lang="ts">
import { onUnmounted } from "vue";
import ServerMockStartScreen from "./ServerMockStartScreen.vue";
import { useMockAvailability } from "../useMockAvailability";
import type { ServerMockSession } from "../useServerMockSession";

/**
 * The start screen with its one read of the server's availability. Mounted only when there is no exam to resume
 * (so an exam in progress never makes this request), and mounted afresh each time the learner returns to it.
 */
const props = defineProps<{ courseId: string; courseTitle?: string; session: ServerMockSession }>();
const availability = useMockAvailability(props.courseId);
onUnmounted(availability.dispose);
</script>

<template>
  <ServerMockStartScreen
    :course-title="courseTitle"
    :availability="availability.state.value"
    :refusal="session.refusal.value"
    :busy="session.busy.value"
    :start-unconfirmed="session.startUnconfirmed.value"
    @start="session.start()"
    @retry-availability="availability.retry()"
    @retry-start="session.retryStart()"
  />
</template>
