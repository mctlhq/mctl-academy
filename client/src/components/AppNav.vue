<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { MSelect } from "@mctlhq/ui";
import { calculateStudyStreak, getMistakeQuestionIds, progressVersion } from "../services/progressStore";
import { useCourseStore } from "../services/courseStore";
import { questionIdsForCourse } from "../services/contentBundle";
import { findCourse } from "../services/courseCatalog";
import { courseScopedLocation, isCourseScopedRoute } from "../router/courseQuery";
import UserNav from "./UserNav.vue";
import type { UserProfile } from "../types/user";

defineProps<{ user: UserProfile | null; loading: boolean }>();

const router = useRouter();
const route = useRoute();
const streak = ref(calculateStudyStreak());
// Courses come from the generated catalog (content/courses/*.yaml), including
// ones with no published questions yet — those render disabled as "Coming
// soon" rather than being hidden, so the roadmap is visible without ever
// letting a learner select a course that would show another course's content.
const { courses, currentCourseId, setCourse, canSelect } = useCourseStore();
// The select may truncate a long title on a phone; its title attribute and
// every learning page's own context line carry the full name.
const currentCourse = computed(() => findCourse(currentCourseId.value));

// MSelect options: unavailable courses stay listed but disabled, so the
// roadmap is visible without ever being selectable.
const courseOptions = computed(() =>
  courses.map((c) => ({
    value: c.id,
    label: c.available ? c.title : `${c.title} — Coming soon`,
    disabled: !c.available,
  })),
);

async function onCourseChange(next: string) {
  if (!next) return;
  const revert = () => {
    // Put the controls back where they were (unavailable course, or a
    // navigation that did not happen). MSelect is controlled by
    // currentCourseId, which did not change, so nothing re-renders it: the
    // native control still shows the refused pick until it is reset here.
    // Both switchers (header and drawer) share this handler.
    header.value?.querySelectorAll<HTMLSelectElement>("[data-course-switcher] select").forEach((control) => {
      control.value = currentCourseId.value ?? "";
    });
  };
  // On a course page the page *is* the course, so picking another one has to
  // move to that course's page: changing only the stored selection left the
  // learner looking at course X with course Y in the switcher. Navigate first
  // and select after — selecting first would remount the still-current
  // /courses/X view (App.vue keys it on the course id), which syncs the store
  // back to X.
  if (route.name === "course") {
    if (!canSelect(next)) return revert();
    const failure = await router.push(`/courses/${encodeURIComponent(next)}`);
    if (failure) return revert();
    setCourse(next);
    return;
  }
  const previous = currentCourseId.value;
  if (!setCourse(next)) return revert();
  // Keep a course-scoped URL shareable after the switcher changes the bank.
  // Also rewrite ?course= if it is still on the current URL, so a refresh
  // cannot restore the previous course.
  if ((isCourseScopedRoute(route) || route.query.course) && route.query.course !== next) {
    const failure = await router.replace({ query: { ...route.query, course: next }, hash: route.hash });
    if (failure) {
      if (previous) setCourse(previous);
      revert();
    }
  }
}
// AppNav is not remounted on navigation (unlike the routed views), so its
// mistake-count badge needs its own refresh trigger: every completed
// navigation, and every time App.vue bumps syncVersion after a
// syncFromServer() completes.
// Scoped to the selected course, like the Mistakes screen the badge links to:
// the badge and the page behind it must never disagree.
function courseMistakeCount(): number {
  const inCourse = questionIdsForCourse(currentCourseId.value);
  return getMistakeQuestionIds().filter((id) => inCourse.has(id)).length;
}

const mistakeCount = ref(courseMistakeCount());
function refreshLearningSummary() {
  mistakeCount.value = courseMistakeCount();
  streak.value = calculateStudyStreak();
}
router.afterEach(refreshLearningSummary);
watch(currentCourseId, refreshLearningSummary);
watch(progressVersion, refreshLearningSummary);
const syncVersion = inject<Ref<number>>("syncVersion");
if (syncVersion) {
  watch(syncVersion, refreshLearningSummary);
}

// Mobile drawer (mctl-design 0.20.0 site.css owns the look; the behaviour is
// ours): data-nav-open on the header, Escape / outside click / navigation /
// viewport growth close it, focus returns to the burger.
const header = ref<HTMLElement | null>(null);
const burger = ref<HTMLButtonElement | null>(null);
const navOpen = ref(false);
function closeNav(returnFocus = false) {
  if (!navOpen.value) return;
  navOpen.value = false;
  if (returnFocus) burger.value?.focus();
}
function focusDirectoryTrigger() {
  const buttons = document.querySelectorAll<HTMLButtonElement>('[popovertarget="mx-apps"]');
  Array.from(buttons)
    .find((button) => button.getClientRects().length)
    ?.focus();
}

// The disappearing element may still have focus at the media event, or
// the browser can blur it first. Handle either order, including the links
// nested in the mobile directory. Ordinary dismissal must not steal focus.
function restoreHiddenControl(event: FocusEvent) {
  if (!event.relatedTarget && event.target instanceof HTMLElement && !event.target.getClientRects().length) {
    restoreDirectoryFocus(event.target);
  }
}

function restoreDirectoryFocus(target: Element | null) {
  const menu = document.getElementById("mx-apps");
  const open = menu?.hidePopover && menu.matches(":popover-open");
  const inside = open && menu.contains(target);
  const trigger = target?.matches('.mx-head [popovertarget="mx-apps"]');
  const hiddenLink = target?.matches(".mx-links > a") && !target.getClientRects().length;
  if (inside || trigger || hiddenLink) focusDirectoryTrigger();
}

function closeOnLayoutChange() {
  const menu = document.getElementById("mx-apps");
  restoreDirectoryFocus(document.activeElement);
  if (menu?.hidePopover && menu.matches(":popover-open")) menu.hidePopover();
}

function dismissDirectory(event: FocusEvent) {
  const menu = document.getElementById("mx-apps");
  const target = event.target;
  if (!menu?.hidePopover || !(target instanceof Element) || menu.contains(target)) return;
  if (target.getAttribute("popovertarget") === menu.id) return;
  if (menu.matches(":popover-open")) menu.hidePopover();
}
function onKeydown(e: KeyboardEvent) {
  if (e.key !== "Escape" || !navOpen.value || e.defaultPrevented) return;
  const menu = document.getElementById("mx-apps");
  if (menu?.hidePopover && menu.matches(":popover-open")) return;
  closeNav(true);
}
function onPointerDown(e: PointerEvent) {
  const nav = header.value?.querySelector(".mctl-site-nav");
  const target = e.target as Node;
  if (navOpen.value && !nav?.contains(target) && !burger.value?.contains(target)) closeNav();
}
const wide =
  typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(min-width: 981px)") : null;
function onWide(e: MediaQueryListEvent) {
  if (e.matches) closeNav();
}
const directoryLayout = typeof window !== "undefined" ? window.matchMedia?.("(max-width: 960px)") : undefined;
onMounted(() => {
  directoryLayout?.addEventListener?.("change", closeOnLayoutChange);
  document.addEventListener("focusin", dismissDirectory);
  document.addEventListener("focusout", restoreHiddenControl);
  document.addEventListener("keydown", onKeydown);
  document.addEventListener("pointerdown", onPointerDown);
  wide?.addEventListener("change", onWide);
});
onBeforeUnmount(() => {
  directoryLayout?.removeEventListener?.("change", closeOnLayoutChange);
  document.removeEventListener("focusin", dismissDirectory);
  document.removeEventListener("focusout", restoreHiddenControl);
  document.removeEventListener("keydown", onKeydown);
  document.removeEventListener("pointerdown", onPointerDown);
  wide?.removeEventListener("change", onWide);
});
router.afterEach(() => closeNav());

const links = computed(() => [
  { to: "/", label: "Home" },
  { to: courseScopedLocation("/practice", currentCourseId.value), label: "Practice" },
  { to: courseScopedLocation("/mock", currentCourseId.value), label: "Mock exam" },
  { to: courseScopedLocation("/mistakes", currentCourseId.value), label: "Mistakes", isMistakes: true },
  { to: courseScopedLocation("/dashboard", currentCourseId.value), label: "Progress" },
  { to: "/mcp-guide", label: "Connect via MCP" },
]);
const mistakesScopeLabel = computed(() => {
  const title = currentCourse.value?.title;
  return title ? `Mistakes in ${title}` : "Mistakes in the selected course";
});
</script>

<template>
  <header class="mx-head">
    <div class="mx-bar" id="mx-bar">
      <a class="mx-logo" href="https://mctl.ai/" aria-label="MCTL home"><span>M</span>CTL</a>
      <nav class="mx-links" aria-label="MCTL">
        <button type="button" popovertarget="mx-apps" class="mx-wide">
          Apps
          <svg
            width="16"
            height="16"
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
        <a class="mx-fallback" href="#mx-apps">Menu</a>
        <div id="mx-apps" class="mx-picker" popover="auto">
          <a class="mx-fallback" href="#mx-bar">Close menu</a>
          <a href="https://tg.mctl.ai/">Telegram</a>
          <a href="https://alice.mctl.ai/en/">Alice</a>
          <a href="https://jf.mctl.ai/">Job Feed</a>
          <a href="https://academy.mctl.ai/" aria-current="true">Academy</a>
        </div>
      </nav>
      <button type="button" popovertarget="mx-apps" class="mx-menu" aria-label="MCTL menu">
        <svg
          width="22"
          height="22"
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M3 7h18M3 12h18M3 17h18" />
        </svg>
      </button>
    </div>
  </header>
  <div
    ref="header"
    class="mx-sub app-sections app-nav mctl-site-header mctl-site-header--app mctl-site-header--drawer-wide"
    :data-nav-open="navOpen ? '' : null"
  >
    <div class="mctl-site-container mctl-site-header__inner">
      <RouterLink class="mx-sub-name" to="/" aria-label="Academy home">Academy</RouterLink>
      <div
        class="mctl-site-header__context mctl-site-header__context--select app-nav-context"
        data-course-switcher
      >
        <label class="sr-only" for="course-select">Course</label>
        <MSelect
          id="course-select"
          size="sm"
          class="course-select"
          data-testid="course-select"
          :title="currentCourse?.title"
          :options="courseOptions"
          :model-value="currentCourseId ?? ''"
          @update:model-value="onCourseChange"
        />
      </div>
      <nav id="site-nav" class="mctl-site-nav" aria-label="Main">
        <RouterLink
          v-for="link in links"
          :key="link.label"
          :to="link.to"
          class="app-nav-link"
          :aria-label="link.isMistakes ? `${mistakesScopeLabel}, ${mistakeCount} to review` : link.label"
          :title="link.isMistakes ? `${mistakesScopeLabel}. Count is for the selected course.` : undefined"
        >
          <span>{{ link.label }}</span>
          <span
            v-if="link.isMistakes"
            class="mctl-site-badge mistake-badge"
            :class="{ 'mistake-badge-empty': mistakeCount === 0 }"
            data-testid="mistake-badge"
            aria-hidden="true"
            >{{ mistakeCount }}</span
          >
        </RouterLink>
        <!-- Drawer only (hidden above 980px, where the header shows the
             switcher): the drawer covers the header's switcher while it is
             open, so it carries its own. Separate classes keep it out of the
             header's layout checks. -->
        <div class="drawer-settings" data-course-switcher>
          <label class="drawer-settings-label" for="course-select-drawer">Course</label>
          <MSelect
            id="course-select-drawer"
            size="md"
            class="drawer-course-select"
            data-testid="course-select-drawer"
            :title="currentCourse?.title"
            :options="courseOptions"
            :model-value="currentCourseId ?? ''"
            @update:model-value="onCourseChange"
          />
        </div>
      </nav>
      <div class="mctl-site-header__actions">
        <span
          v-if="streak > 0"
          class="streak"
          :title="`Practiced ${streak} ${streak === 1 ? 'day' : 'days'} in a row`"
        >
          <span aria-hidden="true">●</span> {{ streak }} {{ streak === 1 ? "day" : "days" }}
          <span class="sr-only">of practice in a row</span>
        </span>
        <UserNav class="mx-account" :user="user" :loading="loading" />
        <button
          ref="burger"
          type="button"
          class="mctl-site-burger"
          aria-label="Course sections"
          aria-controls="site-nav"
          :aria-expanded="navOpen"
          @click="navOpen = !navOpen"
        >
          <span class="burger-label">Sections</span>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mx-account :deep(.user-nav-name) {
  max-width: 8rem;
  overflow: hidden;
  white-space: nowrap;
  overflow-wrap: normal;
  text-overflow: ellipsis;
}
.app-sections {
  /* Not sticky like a header, but still positioned: site.css paints the blurred
     backdrop on an absolute ::before with inset 0, which would otherwise cover
     the whole viewport. */
  position: relative;
  height: auto;
  min-height: 3.75rem;
}
.mctl-site-header__inner {
  gap: 1.5rem;
  min-height: 3.75rem;
}
/* The name opens the row; the course picker and the tabs follow it. */
.app-nav .mx-sub-name {
  margin-inline-end: 0;
}
/* The current tab, as in the other services' rows. */
.app-nav .mctl-site-nav .app-nav-link[aria-current="page"] {
  text-underline-offset: 0.5em;
}
/* site.css draws a "/" before the context for a brand that this row no longer has. */
.app-nav.mctl-site-header .mctl-site-header__context.app-nav-context::before {
  content: none;
}
/* The switcher is MSelect size="sm" in site.css's --select context (0.21.0),
   which supplies the header type, chevron and focus state; only the width
   cap is ours. */
.course-select {
  max-width: 12rem;
}

/* The drawer's own course switcher: only while the nav is the drawer
   (<=980px); above that the header row shows it. */
.drawer-settings {
  display: none;
}

@media (max-width: 980px) {
  .drawer-settings {
    display: grid;
    gap: 12px;
    width: 100%;
    margin-top: 8px;
    padding-top: 20px;
    border-top: 1px solid var(--surface-line);
    font-family: var(--font-display);
    font-size: var(--text-caption-size);
  }
}

.drawer-settings-label {
  color: var(--surface-fg-subtle);
  font-family: var(--font-mono);
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.drawer-course-select {
  width: 100%;
}

/* The header's type (display face), not MSelect's mono: in a 250px drawer
   the mono face cut "AI Solutions Architect" to "AI Solutions Ar". */
.drawer-course-select :deep(.m-select__control) {
  min-height: 2.75rem;
  padding-inline: 0.75rem 1.75rem;
  font-family: var(--font-display);
  font-size: var(--site-nav-size);
  text-overflow: ellipsis;
}

.mistake-badge-empty {
  color: var(--surface-fg-subtle);
}

.streak {
  color: var(--surface-fg-subtle);
  font-size: var(--text-caption-size);
  white-space: nowrap;
}

.streak span {
  color: var(--status-ok);
}

@media (max-width: 1120px) {
  .streak {
    display: none;
  }
}

/* 44px touch targets through tablet width. */
@media (max-width: 980px) {
  .mctl-site-burger,
  .app-nav-link,
  .user-nav-signed-in :deep(summary),
  .user-nav-signin :deep(.signin-github),
  .user-nav-signin :deep(.signin-zitadel) {
    min-width: 2.75rem;
    min-height: 2.75rem;
  }

  /* The control, not MSelect's wrapper: outranks the sm height (0,3,0). */
  .app-nav-context .course-select :deep(.m-select__control) {
    height: 2.75rem;
  }
}

/* The ZITADEL long label is operator text of any length: bound it so it cannot
   squeeze the course picker (was 561-980px before the shared shell). */
@media (min-width: 561px) and (max-width: 980px) {
  .user-nav-signin :deep(.signin-zitadel .signin-label) {
    display: inline-block;
    max-width: 14rem;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    vertical-align: bottom;
  }
}

/* The top bar has its own menu button, so this one says what it opens. It
   keeps .mctl-site-burger (the drawer contract hangs on it): closed, the text
   label replaces the two lines; open, the shared close cross replaces the
   label, which keeps its width so nothing moves. */
@media (max-width: 980px) {
  .app-nav .mctl-site-burger {
    width: auto;
    height: 2.75rem;
    padding-inline: 0.875rem;
    border: 1px solid var(--surface-line);
    border-radius: var(--mctl-radius-pill);
    font-family: var(--font-display);
    font-size: var(--site-nav-size);
    white-space: nowrap;
  }

  .app-nav:not([data-nav-open]) .mctl-site-burger::before,
  .app-nav:not([data-nav-open]) .mctl-site-burger::after {
    content: none;
  }

  .app-nav[data-nav-open] .mctl-site-burger::before,
  .app-nav[data-nav-open] .mctl-site-burger::after {
    right: calc(50% - 10px);
    left: calc(50% - 10px);
  }

  .app-nav[data-nav-open] .mctl-site-burger {
    border-color: transparent;
  }

  .app-nav[data-nav-open] .burger-label {
    visibility: hidden;
  }
}

/* Up to 980px the nav is the drawer (.mctl-site-header--drawer-wide:
   course, five tabs and the account control do not fit one row below that).
   The burger sits inside the actions slot, as the site.css 0.20.2 header
   contract asks, so it keeps the slot's gap next to the account control. */

@media (max-width: 767px) {
  .user-nav-signin :deep(.signin-label) {
    display: none;
  }

  .user-nav-signin :deep(.signin-github) {
    justify-content: center;
    padding: 0;
  }

  /* The only sign-in says so; a lone GitHub mark reads as a link to GitHub. */
  .user-nav-signin :deep(.signin-only) {
    padding-inline: 0.75rem;
  }

  .user-nav-signin :deep(.signin-only svg) {
    display: none;
  }

  .user-nav-signin :deep(.signin-only .signin-label) {
    display: inline;
  }

  .user-nav-signin :deep(.signin-zitadel .signin-label-short) {
    display: inline-block;
    max-width: 6rem;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    vertical-align: bottom;
  }
}

/* Phones: the course name is what changes every tab, so it keeps room. The
   page title names Academy there. */
@media (max-width: 560px) {
  .app-nav .mx-sub-name {
    display: none;
  }

  .mctl-site-header__inner {
    gap: 4px;
  }

  .mctl-site-header__context {
    padding-inline: 0 4px;
  }

  /* site.css caps the context at 40vw once the burger shows, which left
     "AI Clo…" at 375px. Here the course takes all the room the actions leave
     instead (a min-width would only push the burger into the
     page gutter). Chained to outrank site.css's :has() selector. */
  .app-nav.mctl-site-header .mctl-site-header__context.app-nav-context {
    flex: 1 1 auto;
    min-width: 0;
    max-width: none;
  }

  .course-select {
    flex: 1 1 auto;
    max-width: none;
  }

  .app-nav-context .course-select :deep(.m-select__control) {
    padding-inline: 0.5rem 1.5rem;
  }

  .mctl-site-header__actions {
    gap: 4px;
  }
}

/* Phones: one row, the course select, the account and the section menu. */
@media (max-width: 480px) {
  .app-nav.mctl-site-header .mctl-site-header__inner {
    gap: 8px;
  }

  .app-nav.mctl-site-header .mctl-site-header__context.app-nav-context {
    padding: 0;
  }

  .course-select {
    width: 100%;
  }
}
</style>
