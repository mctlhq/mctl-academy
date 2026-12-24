import { createRouter, createWebHistory, type RouteLocationNormalized } from "vue-router";
import PracticeView from "../views/PracticeView.vue";
import MistakesView from "../views/MistakesView.vue";
import MockView from "../views/MockView.vue";
import DashboardView from "../views/DashboardView.vue";
import HomeView from "../views/HomeView.vue";
import CourseView from "../views/CourseView.vue";
import McpGuideView from "../views/McpGuideView.vue";
import AdminStatsView from "../views/AdminStatsView.vue";
import NotFoundView from "../views/NotFoundView.vue";
import { useCourseStore } from "../services/courseStore";
import { HOME_TITLE, pageTitle } from "../seo/courseMeta.mjs";
import { CONSENT_PATH, LOGIN_PATH, PRIVACY_PATH, SUPPORT_PATH, TERMS_PATH } from "../seo/spaRoutes.mjs";
import { isCourseScopedPath, queryCourseId } from "./courseQuery";

export { pageTitle };

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/", name: "home", component: HomeView, meta: { title: "Home" } },
    {
      path: "/courses/:courseId",
      name: "course",
      component: CourseView,
      meta: { title: "Course" },
    },
    { path: "/practice", name: "practice", component: PracticeView, meta: { title: "Practice" } },
    { path: "/mcp-guide", name: "mcp-guide", component: McpGuideView, meta: { title: "Connect via MCP" } },
    // Lazy, so the policy text stays out of the main bundle. The title is the
    // heading of PRIVACY.md (PRIVACY_TITLE; PrivacyView.test.ts keeps them equal).
    {
      path: PRIVACY_PATH,
      name: "privacy",
      component: () => import("../views/PrivacyView.vue"),
      meta: { title: "Privacy" },
    },
    // Lazy like /privacy. The title is the page's own heading (SUPPORT_TITLE;
    // SupportView.test.ts keeps them equal).
    {
      path: SUPPORT_PATH,
      name: "support",
      component: () => import("../views/SupportView.vue"),
      meta: { title: "Support" },
    },
    {
      path: TERMS_PATH,
      name: "terms",
      component: () => import("../views/TermsView.vue"),
      meta: { title: "Terms of Service" },
    },
    { path: "/mistakes", name: "mistakes", component: MistakesView, meta: { title: "Review mistakes" } },
    { path: "/mock", name: "mock", component: MockView, meta: { title: "Mock exam" } },
    { path: "/dashboard", name: "dashboard", component: DashboardView, meta: { title: "Progress" } },
    // Unlisted — no AppNav entry, same convention as the moderator-only
    // /api/reports route it reads from. Reachable by direct URL only.
    { path: "/admin/stats", name: "admin-stats", component: AdminStatsView, meta: { title: "Stats" } },
    // Served only while ACADEMY_MCP_AUTH=on (FLAG_GATED_SPA_PATHS); lazy so the
    // main bundle is unchanged.
    {
      path: LOGIN_PATH,
      name: "oauth-login",
      component: () => import("../views/LoginView.vue"),
      meta: { title: "Sign in to connect an app" },
    },
    {
      path: CONSENT_PATH,
      name: "oauth-consent",
      component: () => import("../views/OAuthConsentView.vue"),
      meta: { title: "Connect an app" },
    },
    {
      path: "/:pathMatch(.*)*",
      name: "not-found",
      component: NotFoundView,
      meta: { title: "Page not found" },
    },
  ],
  scrollBehavior: scrollPosition,
});

router.beforeEach((to) => {
  const queryCourse = queryCourseId(to.query);
  if (!queryCourse) return;
  const { setCourse, canSelect } = useCourseStore();
  if (canSelect(queryCourse)) {
    setCourse(queryCourse);
    // Keep ?course= only on Practice, Mock, Mistakes and Progress, where the
    // URL is meant to stay shareable. Elsewhere the switcher does not rewrite
    // the query, so a leftover ?course= would restore the old course on refresh.
    if (isCourseScopedPath(to.path)) return;
    const nextQuery = { ...to.query };
    delete nextQuery.course;
    return { path: to.path, query: nextQuery, hash: to.hash, replace: true };
  }
  const nextQuery = { ...to.query };
  delete nextQuery.course;
  return { path: to.path, query: nextQuery, hash: to.hash, replace: true };
});

type Location = Pick<RouteLocationNormalized, "path" | "matched">;

/**
 * A new page starts at the top; a query-only change (a practice domain
 * filter) or back/forward keeps the browser's own position.
 */
export function scrollPosition(
  to: Pick<Location, "path">,
  from: Pick<Location, "path">,
  savedPosition: { left: number; top: number } | null,
) {
  if (savedPosition) return savedPosition;
  if (to.path !== from.path) return { top: 0 };
  return false as const;
}

/**
 * After an in-app navigation (not the first load), focus moves to the main
 * region so keyboard and screen-reader users start at the new page rather
 * than on the link they just activated. Query-only changes keep focus.
 */
export function shouldFocusMain(to: Location, from: Location): boolean {
  return from.matched.length > 0 && to.path !== from.path;
}

router.afterEach((to, from) => {
  if (typeof document === "undefined") return;
  if (to.name === "home") {
    document.title = HOME_TITLE;
  } else if (to.name !== "course") {
    document.title = pageTitle(to.meta.title);
  }
  if (shouldFocusMain(to, from)) {
    requestAnimationFrame(() => document.getElementById("main-content")?.focus({ preventScroll: true }));
  }
});
