import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pageTitle, router, scrollPosition, shouldFocusMain } from "./index";
import { HOME_TITLE } from "../seo/courseMeta.mjs";
import { resetCourseStore, useCourseStore } from "../services/courseStore";
import { COURSE_PATH_PREFIX, FLAG_GATED_SPA_PATHS, STATIC_SPA_PATHS } from "../seo/spaRoutes.mjs";

describe("router", () => {
  it("names each page in the document title", () => {
    expect(pageTitle("Practice")).toBe("Practice · mctl academy");
    expect(pageTitle(undefined)).toBe("mctl academy");
  });

  it("sends an unknown URL to the not-found page instead of a blank screen", () => {
    expect(router.resolve("/no-such-page").name).toBe("not-found");
    expect(router.resolve("/practice?domain=domain-1").name).toBe("practice");
  });

  it("has exactly the pages the server answers 200 for (client/src/seo/spaRoutes.mjs)", () => {
    // server/spa.mjs returns 404 for any path not in that list, so a page
    // added here but not there would render fine and still tell crawlers 404.
    const paths = router.getRoutes().map((r) => r.path);
    const dynamic = paths.filter((p) => p.includes(":"));
    expect(dynamic.sort()).toEqual(["/:pathMatch(.*)*", `${COURSE_PATH_PREFIX}:courseId`]);
    expect(paths.filter((p) => !p.includes(":")).sort()).toEqual(
      [...STATIC_SPA_PATHS, ...FLAG_GATED_SPA_PATHS].sort(),
    );
  });

  it("resolves course landing pages", () => {
    const courseRoute = router.resolve("/courses/agentic-ai-builder");
    expect(courseRoute.name).toBe("course");
    expect(courseRoute.params.courseId).toBe("agentic-ai-builder");

    // Certifications alias was removed to comply with LEGAL.md search positioning
    const certRoute = router.resolve("/certifications/ai-cloudops-engineer");
    expect(certRoute.name).toBe("not-found");
  });

  it("handles ?course= deep link parameter and keeps it in the query", async () => {
    resetCourseStore();
    const { currentCourseId, setCourse } = useCourseStore();

    await router.push("/practice?course=ai-leader&domain=domain-1");
    expect(currentCourseId.value).toBe("ai-leader");
    expect(router.currentRoute.value.path).toBe("/practice");
    expect(router.currentRoute.value.query).toEqual({ course: "ai-leader", domain: "domain-1" });

    // A later in-app course change is a store write; the switcher also rewrites
    // ?course= (AppNav) so a refresh does not snap back to the previous id.
    setCourse("agentic-ai-builder");
    expect(currentCourseId.value).toBe("agentic-ai-builder");
  });

  it("keeps ?course= on Mock, Mistakes and Progress the same way as Practice", async () => {
    resetCourseStore();
    const { currentCourseId } = useCourseStore();
    for (const path of ["/mock", "/mistakes", "/dashboard"]) {
      await router.push(`${path}?course=ai-cloudops-engineer`);
      expect(currentCourseId.value).toBe("ai-cloudops-engineer");
      expect(router.currentRoute.value.path).toBe(path);
      expect(router.currentRoute.value.query.course).toBe("ai-cloudops-engineer");
    }
  });

  it("applies ?course= on Home and then drops it so a later switch is not reverted", async () => {
    resetCourseStore();
    const { currentCourseId, setCourse } = useCourseStore();

    await router.push("/?course=ai-leader");
    expect(currentCourseId.value).toBe("ai-leader");
    expect(router.currentRoute.value.path).toBe("/");
    expect(router.currentRoute.value.query.course).toBeUndefined();

    setCourse("agentic-ai-builder");
    expect(currentCourseId.value).toBe("agentic-ai-builder");
    expect(router.currentRoute.value.query.course).toBeUndefined();
  });

  it("strips unavailable ?course= query param without switching course", async () => {
    resetCourseStore();
    const { currentCourseId } = useCourseStore();
    const initialCourse = currentCourseId.value;

    await router.push("/practice?course=non-existent-track&domain=domain-2");
    expect(currentCourseId.value).toBe(initialCourse);
    expect(router.currentRoute.value.path).toBe("/practice");
    expect(router.currentRoute.value.query).toEqual({ domain: "domain-2" });
  });

  it("sets new page title when navigating away from course view", async () => {
    document.title = "";
    await router.push("/courses/agentic-ai-builder");
    expect(router.currentRoute.value.name).toBe("course");

    // Navigating away updates document.title via router.afterEach
    await router.push("/practice");
    expect(document.title).toBe("Practice · mctl academy");
  });

  it("keeps the home page title the server rendered instead of 'Home · mctl academy'", async () => {
    document.title = "";
    await router.push("/practice");
    await router.push("/");
    expect(document.title).toBe(HOME_TITLE);
  });

  it("HOME_TITLE is the <title> of index.html, so the server and client cannot drift", () => {
    const html = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../index.html"), "utf-8");
    const match = html.match(/<title>([\s\S]*?)<\/title>/);
    expect(match?.[1]).toBe(HOME_TITLE);
  });

  it("scrolls a new page to the top but keeps position for query-only changes and back/forward", () => {
    expect(scrollPosition({ path: "/mock" }, { path: "/practice" }, null)).toEqual({ top: 0 });
    expect(scrollPosition({ path: "/practice" }, { path: "/practice" }, null)).toBe(false);
    expect(scrollPosition({ path: "/" }, { path: "/practice" }, { left: 0, top: 420 })).toEqual({
      left: 0,
      top: 420,
    });
  });

  it("moves focus to the main region only on an in-app page change", () => {
    const at = (path: string, loaded = true) => ({
      path,
      matched: loaded ? router.resolve(path).matched : [],
    });
    expect(shouldFocusMain(at("/mock"), at("/practice"))).toBe(true);
    expect(shouldFocusMain(at("/practice"), at("/practice"))).toBe(false);
    expect(shouldFocusMain(at("/practice"), at("/", false))).toBe(false);
  });
});
