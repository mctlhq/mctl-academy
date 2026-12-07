<script setup lang="ts">
import { MButton } from "@mctlhq/ui";

/**
 * The two states of the mock screen before it knows how the mock works (issue #710, A7, PR2b): the capability
 * read is in flight, or it failed. A failed read is an error with a retry, never "off": nothing is started and
 * no client mock is shown in its place.
 */
defineProps<{ state: "loading" | "unknown" }>();
defineEmits<{ retry: [] }>();
</script>

<template>
  <section v-if="state === 'unknown'" class="mock-pending" data-testid="mock-capability-error">
    <h1>Mock exam</h1>
    <p role="alert">
      We could not check how the mock exam works right now, so we have not started one. Nothing was changed.
    </p>
    <MButton type="button" data-testid="mock-capability-retry" @click="$emit('retry')">Try again</MButton>
  </section>
  <section v-else class="mock-pending" data-testid="mock-capability-loading">
    <h1>Mock exam</h1>
    <p role="status" aria-live="polite">Loading your mock exam…</p>
  </section>
</template>

<style scoped>
.mock-pending {
  width: min(100%, 40rem);
  margin: 0 auto;
}
</style>
