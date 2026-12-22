<script setup lang="ts">
import { computed, provide, ref, watch } from "vue";
import { useRoute } from "vue-router";
import AppNav from "./components/AppNav.vue";
import AppFooter from "./components/AppFooter.vue";
import SkipLink from "./components/SkipLink.vue";
import { authClient } from "./authClient";
import type { UserProfile } from "./types/user";
import { useCourseStore } from "./services/courseStore";
import { setProgressOwner, setSyncEnabled, syncFromServer } from "./services/progressStore";

const sessionState = authClient.useSession();
const route = useRoute();
const focusedPractice = computed(() => route.name === "practice" || route.name === "mistakes");
// Screens that set their own vertical rhythm get a padding modifier on <main>
// (app.css) instead of pulling themselves into its padding with negative
// margins.
// Documents use the shared .mx-doc, which has its own block padding.
const DOCUMENT_ROUTES = ["mcp-guide", "privacy", "support", "terms"];
const mainClass = computed(() => {
  if (focusedPractice.value) return "app-main--focused";
  if (DOCUMENT_ROUTES.includes(String(route.name))) return "app-main--compact app-main--document";
  return route.name === "home" ? "app-main--compact" : "";
});
// Every surface that restores learner-scoped state on mount. The mock exam is
// one too: its in-progress session is keyed per owner, and rendering it as the
// guest first would show the start screen instead of the exam being taken.
const waitsForSession = computed(() => focusedPractice.value || route.name === "mock");
const authLoading = computed(() => sessionState.value?.isPending ?? true);
// Practice, Mistakes and Mock wait for the session so the per-account storage key is
// known before a persisted session is restored. That wait must not become a
// blank screen: if the session request hangs (API restart, proxy timeout), the
// learning surfaces render for a guest after this many milliseconds and remount
// under the account key once the session settles — the same remount a normal
// sign-in triggers via the RouterView key below.
const AUTH_SETTLE_FALLBACK_MS = 3000;
const authSettled = ref(!authLoading.value);
let settleTimer: ReturnType<typeof setTimeout> | undefined;
watch(
  authLoading,
  (loading) => {
    if (settleTimer !== undefined) clearTimeout(settleTimer);
    if (!loading) {
      authSettled.value = true;
      return;
    }
    settleTimer = setTimeout(() => {
      authSettled.value = true;
    }, AUTH_SETTLE_FALLBACK_MS);
  },
  { immediate: true },
);
const user = computed<UserProfile | null>(
  () => (sessionState.value?.data?.user as UserProfile | undefined) ?? null,
);

// Exposed so any routed view can gate authenticated-only UI (e.g.
// PracticeContent.vue's vote widget) without re-calling
// authClient.useSession() a second time or prop-drilling through RouterView —
// same pattern as syncVersion below.
provide("currentUser", user);

// Bumped after a successful syncFromServer() so views that inject it (see
// AppNav.vue, DashboardScreen.vue, HomeScreen.vue, MistakesView.vue) can
// reactively refresh their progress/mistake data. Deliberately NOT part of
// the RouterView remount key below: background sync must not interrupt an
// open question or a running Mock. Local writes also notify progressVersion.
const syncVersion = ref(0);
provide("syncVersion", syncVersion);

// The course-switch remount boundary. Every learning surface is scoped to the
// selected course and account. Remount to restore that scope's own persisted
// session rather than re-filtering a running session in place.
const { currentCourseId } = useCourseStore();

watch(
  () => [authLoading.value, user.value?.id],
  (_value, _oldValue, onCleanup) => {
    if (authLoading.value) return;

    if (user.value) {
      let cancelled = false;
      onCleanup(() => {
        cancelled = true;
      });

      setProgressOwner(user.value.id);
      setSyncEnabled(true);
      syncFromServer()
        .then(() => {
          // Auth state may have changed again before this settled (e.g. the
          // learner signed out mid-sync) — a stale callback must not bump
          // syncVersion against a state it no longer corresponds to.
          if (!cancelled) {
            syncVersion.value += 1;
          }
        })
        .catch((err) => {
          // A failed sync leaves local progress as the source of truth for
          // this session — not ideal, but strictly better than an unhandled
          // rejection, and there is nothing actionable for the learner to do
          // about a transient network/server failure here.
          console.error("[sync] Failed to sync progress from server:", err);
        });
    } else {
      setProgressOwner(null);
      setSyncEnabled(false);
    }
  },
  { immediate: true },
);
</script>

<template>
  <div class="app-shell">
    <SkipLink target="main-content" />
    <AppNav :user="user" :loading="authLoading" />

    <main id="main-content" class="app-main" :class="mainClass" tabindex="-1">
      <RouterView v-slot="{ Component, route: currentRoute }">
        <component
          v-if="!waitsForSession || authSettled"
          :is="Component"
          :key="`${currentRoute.fullPath}-${currentCourseId}-${user?.id ?? 'guest'}`"
        />
        <p v-else class="app-main-pending" role="status" aria-live="polite">Loading your session…</p>
      </RouterView>
    </main>

    <AppFooter />
  </div>
</template>
