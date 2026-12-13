<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { MSelect } from "@mctlhq/ui";
import { calculateStudyStreak, getMistakeQuestionIds, progressVersion } from "../services/progressStore";
import { useCourseStore } from "../services/courseStore";
import { questionIdsForCourse } from "../services/contentBundle";
import { findCourse } from "../services/courseCatalog";
import { currentTheme, setTheme } from "../theme";
import UserNav from "./UserNav.vue";
import { useCollapsingRow } from "./collapsingRow";
import type { UserProfile } from "../types/user";
import { PRIVACY_PATH, SUPPORT_PATH, TERMS_PATH } from "../seo/spaRoutes.mjs";

defineProps<{ user: UserProfile | null; loading: boolean }>();

const router = useRouter();
const route = useRoute();
const theme = ref(currentTheme());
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
  if (!setCourse(next)) revert();
}
function toggleTheme() {
  chooseTheme(theme.value === "dark" ? "light" : "dark");
}

function chooseTheme(next: "dark" | "light") {
  setTheme(next);
  theme.value = next;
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

// Phones only (<=480px): the switcher wraps onto a second header row, which
// tucks away while scrolling down and returns on scroll up, near the top, or
// when focus reaches it. Never while the drawer or the account menu is open.
const switcherRow = ref<HTMLElement | null>(null);
const switcherScrolledAway = useCollapsingRow(
  header,
  switcherRow,
  () => navOpen.value || !!header.value?.querySelector("details[open]"),
);
const switcherCollapsed = computed(() => switcherScrolledAway.value && !navOpen.value);

const links = [
  { to: "/", label: "Home" },
  { to: "/practice", label: "Practice" },
  { to: "/mock", label: "Mock exam" },
  { to: "/mistakes", label: "Mistakes", isMistakes: true },
  { to: "/dashboard", label: "Progress" },
  { to: "/mcp-guide", label: "Connect via MCP" },
];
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
          <a href="https://gm.mctl.ai/">Job Feed</a>
          <a href="https://academy.mctl.ai/" aria-current="true">Academy</a>
          <div class="mx-more">
            <a href="https://mctl.ai/platform/">Platform</a> <a href="https://mctl.ai/approach/">Approach</a>
            <a href="https://docs.mctl.ai/">Docs</a>
          </div>
        </div>
        <a href="https://mctl.ai/platform/">Platform</a> <a href="https://mctl.ai/approach/">Approach</a>
        <a href="https://docs.mctl.ai/">Docs</a>
      </nav>
      <div class="mx-tools">
        <div class="mx-account">
          <UserNav :user="user" :loading="loading" />
        </div>
        <div class="mx-switch" role="group" aria-label="Theme">
          <button
            type="button"
            class="theme-toggle"
            data-mx-theme="light"
            :aria-pressed="theme === 'light'"
            @click="chooseTheme('light')"
            aria-label="Light theme"
          >
            <svg
              width="18"
              height="18"
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <circle cx="12" cy="12" r="4" />
              <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" />
            </svg>
          </button>
          <button
            type="button"
            class="theme-toggle"
            data-mx-theme="dark"
            :aria-pressed="theme === 'dark'"
            @click="chooseTheme('dark')"
            aria-label="Dark theme"
          >
            <svg
              width="18"
              height="18"
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M21 14A9 9 0 0 1 10 3a9 9 0 1 0 11 11Z" />
            </svg>
          </button>
        </div>
      </div>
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
    class="app-sections app-nav mctl-site-header mctl-site-header--app mctl-site-header--drawer-wide"
    :data-nav-open="navOpen ? '' : null"
    :data-switcher-collapsed="switcherCollapsed ? '' : null"
  >
    <div class="mctl-site-container mctl-site-header__inner">
      <div
        ref="switcherRow"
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
          :key="link.to"
          :to="link.to"
          class="app-nav-link"
          :aria-label="link.isMistakes ? `Mistakes, ${mistakeCount} to review` : link.label"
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
        <!-- Drawer only (hidden above 980px, where the header shows both): the
             drawer covers the header's switcher and theme toggle while it is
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
          <button
            type="button"
            class="drawer-theme-toggle"
            data-testid="drawer-theme-toggle"
            :aria-pressed="theme === 'dark'"
            @click="toggleTheme"
          >
            Dark theme
            <span class="drawer-theme-state" aria-hidden="true">{{ theme === "dark" ? "On" : "Off" }}</span>
          </button>
        </div>
      </nav>
      <div class="mctl-site-header__actions">
        <span v-if="streak > 0" class="streak">
          <span aria-hidden="true">●</span> Practiced {{ streak }} {{ streak === 1 ? "day" : "days" }} in a
          row
        </span>
        <button
          ref="burger"
          type="button"
          class="mctl-site-burger"
          aria-label="Menu"
          aria-controls="site-nav"
          :aria-expanded="navOpen"
          @click="navOpen = !navOpen"
        ></button>
      </div>
    </div>
    <nav class="page-sections" aria-label="Academy legal">
      <RouterLink :to="PRIVACY_PATH">Privacy</RouterLink>
      <RouterLink :to="TERMS_PATH">Terms</RouterLink>
      <RouterLink :to="SUPPORT_PATH">Support</RouterLink>
    </nav>
  </div>
</template>

<style scoped>
.mx-account {
  max-width: 11rem;
}
.mx-account :deep(.user-nav-name),
.mx-account :deep(summary) {
  white-space: nowrap;
  overflow-wrap: normal;
  text-overflow: ellipsis;
}
.app-sections {
  position: static;
  width: var(--mx-width, min(1160px, 89%));
  margin: 0.75rem auto 0;
}
.page-sections {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem 1.25rem;
  margin: 0.5rem 0 0;
  font-weight: 600;
  font-size: 0.9rem;
}
.page-sections a {
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  color: var(--surface-fg-muted);
  text-decoration: none;
}
.page-sections a:hover,
.page-sections a.router-link-active {
  color: var(--surface-fg);
}
.app-brand-suffix {
  color: var(--surface-fg-muted);
  font-weight: 400;
}

/* The switcher is MSelect size="sm" in site.css's --select context (0.21.0),
   which supplies the header type, chevron and focus state; only the width
   cap is ours. */
.course-select {
  max-width: 14rem;
}

/* The drawer's own course switcher and theme toggle: only while the nav is
   the drawer (<=980px); above that the header row shows both. */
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

.drawer-theme-toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 2.75rem;
  padding: 0 12px;
  border: 1px solid var(--surface-line);
  border-radius: var(--mctl-radius-md);
  background: transparent;
  color: var(--surface-fg);
  font: inherit;
  font-size: var(--site-nav-size);
  cursor: pointer;
}

.drawer-theme-toggle:hover {
  border-color: var(--surface-line-strong);
}

.drawer-theme-state {
  color: var(--surface-fg-muted);
  font-family: var(--font-mono);
  font-size: var(--text-caption-size);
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
  .mx-switch .theme-toggle,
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

/* Up to 980px the nav is the drawer (.mctl-site-header--drawer-wide: brand,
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

  .user-nav-signin :deep(.signin-zitadel .signin-label-short) {
    display: inline-block;
    max-width: 6rem;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    vertical-align: bottom;
  }
}

/* Phones: the course name is what changes every tab, so it keeps room. */
@media (max-width: 560px) {
  .mctl-site-header__inner {
    gap: 4px;
  }

  .mctl-site-header__context {
    padding-inline: 0 4px;
  }

  /* site.css caps the context at 40vw once the burger shows, which left
     "AI Clo…" at 375px. Here the course takes all the room the brand and the
     actions leave instead (a min-width would only push the burger into the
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

/* Phones: the course switcher gets its own full-width row under the brand
   row. Sharing one row with the brand and three 44px actions left it about
   14px at 411px (an empty box over the theme toggle), and no amount of
   trimming makes a course title fit there. The header grows to two rows;
   the drawer still overlays it from the top, so nothing else moves. */
@media (max-width: 480px) {
  .app-nav.mctl-site-header {
    height: auto;
  }

  .app-nav .mctl-site-header__inner {
    flex-wrap: wrap;
    height: auto;
    row-gap: 0;
    /* Row one keeps the single-row header's height around 44px controls. */
    padding-top: calc((var(--site-header-height) - 2.75rem) / 2);
    padding-bottom: 8px;
  }

  .app-nav .mctl-site-header__actions {
    margin-left: auto;
  }

  .app-nav.mctl-site-header .mctl-site-header__context.app-nav-context {
    order: 1;
    flex: 1 0 100%;
    gap: 0;
    margin-top: 2px;
    padding: 0;
  }

  /* No "/" separator: the switcher no longer follows the brand. */
  .app-nav.mctl-site-header .mctl-site-header__context.app-nav-context::before {
    content: none;
  }

  .course-select {
    width: 100%;
  }

  /* Scrolled away (see collapsingRow.ts). The header keeps its height in the
     layout, so nothing below it moves: only the backdrop shrinks to row one,
     the switcher fades out, and the freed strip lets taps through to the page.
     The switcher stays in the accessibility tree and focusable; focus brings
     it back. */
  .app-nav.mctl-site-header::before {
    transition: clip-path 160ms ease;
  }

  .app-nav .app-nav-context {
    transition:
      opacity 160ms ease,
      transform 160ms ease;
  }

  .app-nav.mctl-site-header[data-switcher-collapsed] {
    border-bottom-color: transparent;
    pointer-events: none;
  }

  .app-nav.mctl-site-header[data-switcher-collapsed]::before {
    clip-path: inset(0 0 calc(100% - var(--site-header-height)) 0);
  }

  /* Row one's own bottom edge, standing in for the header border. */
  .app-nav.mctl-site-header[data-switcher-collapsed]::after {
    content: "";
    position: absolute;
    top: calc(var(--site-header-height) - 1px);
    right: 0;
    left: 0;
    height: 1px;
    background: var(--site-header-border);
    pointer-events: none;
  }

  .app-nav[data-switcher-collapsed] .mctl-site-header__inner > * {
    pointer-events: auto;
  }

  .app-nav.mctl-site-header[data-switcher-collapsed] .mctl-site-header__context.app-nav-context {
    opacity: 0;
    transform: translateY(-8px);
    pointer-events: none;
  }
}

@media (max-width: 480px) and (prefers-reduced-motion: reduce) {
  .app-nav.mctl-site-header::before,
  .app-nav .app-nav-context {
    transition: none;
  }
}

@media (max-width: 400px) {
  /* The full wordmark and three 44px actions overflow a 360px row; "MCTL"
     alone still reads as the mark (the link keeps its "mctl Academy home"
     label). */
  .app-brand-suffix {
    display: none;
  }

  /* Keep the home link a 44px target, centred, so its focus ring frames a
     button-sized box like the actions beside it. */
  .app-brand {
    box-sizing: border-box;
    justify-content: center;
    min-width: 2.75rem;
    min-height: 2.75rem;
  }
}
</style>
