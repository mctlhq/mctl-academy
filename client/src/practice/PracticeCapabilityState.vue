<script setup lang="ts">
import { MButton } from "@mctlhq/ui";

/**
 * The two states of the practice screen before it knows how practice works (issue #709, A6): the capability
 * read is in flight, or it failed. A failed read is an error with a retry, never "off": nothing is started and
 * no local queue is shown.
 */
defineProps<{ state: "loading" | "unknown" }>();
defineEmits<{ retry: [] }>();
</script>

<template>
  <section
    v-if="state === 'unknown'"
    class="practice-pending practice-card"
    data-testid="practice-capability-error"
  >
    <h1>Practice</h1>
    <p role="alert">
      We could not check how practice works right now, so we have not started a session. Nothing was changed.
    </p>
    <MButton type="button" data-testid="practice-capability-retry" @click="$emit('retry')">Try again</MButton>
  </section>
  <section v-else class="practice-pending practice-card" data-testid="practice-capability-loading">
    <h1>Practice</h1>
    <p role="status" aria-live="polite">Loading your practice…</p>
  </section>
</template>

<style scoped>
.practice-card {
  width: min(100%, 43rem);
  margin: 1rem auto 0;
  padding: clamp(1.25rem, 4vw, 2rem);
  border: 1px solid var(--surface-line);
  border-radius: var(--mctl-radius-lg);
  background: var(--surface-elevated);
}
.practice-card h1 {
  margin-top: 0;
}
</style>
