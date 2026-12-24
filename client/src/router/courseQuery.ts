import type { LocationQuery } from "vue-router";

/** Learning surfaces whose selected course belongs in the URL. */
export const COURSE_SCOPED_ROUTE_NAMES = new Set(["practice", "mistakes", "mock", "dashboard"]);
export const COURSE_SCOPED_PATHS = new Set(["/practice", "/mistakes", "/mock", "/dashboard"]);

export function queryCourseId(query: LocationQuery): string | null {
  const raw = Array.isArray(query.course) ? query.course[0] : query.course;
  return typeof raw === "string" && raw ? raw : null;
}

export function isCourseScopedRoute(route: { name?: unknown; path?: string } | unknown): boolean {
  if (typeof route === "string") {
    return COURSE_SCOPED_ROUTE_NAMES.has(route) || COURSE_SCOPED_PATHS.has(route);
  }
  if (!route || typeof route !== "object") return false;
  const { name, path } = route as { name?: unknown; path?: string };
  if (typeof name === "string" && COURSE_SCOPED_ROUTE_NAMES.has(name)) return true;
  return typeof path === "string" && COURSE_SCOPED_PATHS.has(path);
}

export function isCourseScopedPath(path: string): boolean {
  return COURSE_SCOPED_PATHS.has(path);
}

/**
 * A Practice / Mock / Mistakes / Progress location that keeps `?course=` so
 * the page stays bookmarkable. Extra query keys (domain, mode) are preserved.
 */
export function courseScopedLocation(
  path: string,
  courseId: string | null | undefined,
  extra: Record<string, string> = {},
) {
  const query: Record<string, string> = { ...extra };
  if (courseId) query.course = courseId;
  return Object.keys(query).length > 0 ? { path, query } : path;
}

/** Same as courseScopedLocation, as a path string for href checks and MButton. */
export function courseScopedPath(
  path: string,
  courseId: string | null | undefined,
  extra: Record<string, string> = {},
): string {
  const params = new URLSearchParams();
  if (courseId) params.set("course", courseId);
  for (const [key, value] of Object.entries(extra)) params.set(key, value);
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}
