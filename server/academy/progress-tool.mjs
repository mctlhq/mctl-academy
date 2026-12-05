/**
 * academy_get_progress, the one personal tool on /mcp/me.
 *
 * Identity comes only from the verified token row (`authInfo.extra.userId`,
 * set by bearer.mjs). The input schema has no identity field and is strict,
 * so no argument can select another learner. Order of the handler: identity,
 * course scope, read, shape check, stats. The read is bounded: one row per
 * question of the course scope (the learner's latest attempt of it), not the
 * learner's whole history. A failed or malformed read is a typed error, never
 * zero progress, and the caught error is never logged or returned (its message
 * could carry SQL details).
 */
import * as z from "zod";
import { calculateProgressStats, recommendDomain, studyPlan } from "../../shared/progress.mjs";
import { COURSE_ID_PATTERN } from "./catalog.mjs";
import { READ_ONLY, ok, typedError } from "./mcp-result.mjs";
import { emitLog } from "./runtime-report.mjs";
import { authInfoOf } from "./mcp-protocol.mjs";
import { PROGRESS_WIDGET_URI } from "./progress-widget.mjs";
import {
  DASHBOARD_APP_URI,
  PLAN_META_KEY,
  RECOMMENDATION_META_KEY,
  STUDY_PLAN_APP_URI,
} from "./dashboard-widget.mjs";

export const PROGRESS_SCOPE = "server_recorded_attempts";

const progressInput = z.object({ courseId: z.string().min(1).max(64).regex(COURSE_ID_PATTERN) }).strict();

function validLog(log) {
  return (
    Array.isArray(log) &&
    log.every(
      (r) =>
        r !== null &&
        typeof r === "object" &&
        typeof r.questionId === "string" &&
        typeof r.correct === "boolean" &&
        (typeof r.attemptedAt === "string" || r.attemptedAt instanceof Date) &&
        Number.isFinite(new Date(r.attemptedAt).getTime()),
    )
  );
}

const INDEX_WARN_EVERY_MS = 60_000;

function unavailable() {
  // Fixed line: no argument, identity or error text.
  console.error("[mcp] academy_get_progress: progress_unavailable");
  return typedError("progress_unavailable");
}

/**
 * Rate limit for the attempts_index_not_valid warning. The personal router builds
 * a fresh McpServer (and calls registerProgressTool) per request, so this state
 * must live in the long-lived mount, not in the registration closure.
 *
 * @param {() => number} [now]
 * @returns {() => boolean} true when a warning may be emitted now
 */
export function createIndexWarnThrottle(now = Date.now) {
  let last = -Infinity;
  return () => {
    const t = now();
    if (t - last < INDEX_WARN_EVERY_MS) return false;
    last = t;
    return true;
  };
}

/**
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {{
 *   catalog: ReturnType<import("./catalog.mjs").loadAcademyCatalog>,
 *   getUserLatestAttemptsIn: (userId: string, questionIds: string[]) => Promise<any>,
 *   attemptsIndexState?: () => Promise<string>,
 *   now?: () => number,
 *   indexWarnThrottle?: () => boolean,
 *   dashboard?: boolean,
 *   plan?: boolean,
 * }} deps `dashboard` links the personal dashboard view and adds the
 *   recommended domain to the view-facing metadata of a result; `plan`, which
 *   acts only with `dashboard`, links the view version with the study plan
 *   instead and adds the plan there too
 */
export function registerProgressTool(
  server,
  {
    catalog,
    getUserLatestAttemptsIn,
    attemptsIndexState,
    now = Date.now,
    indexWarnThrottle,
    dashboard,
    plan,
  },
) {
  const mayWarn = indexWarnThrottle ?? createIndexWarnThrottle(now);
  const planned = Boolean(dashboard && plan);
  const dashboardUri = planned ? STUDY_PLAN_APP_URI : DASHBOARD_APP_URI;
  server.registerTool(
    "academy_get_progress",
    {
      title: "Your progress in a course",
      description:
        "Your progress in one course: attempted, correct and unseen questions overall and per domain. Counts cover only attempts recorded on the server.",
      inputSchema: progressInput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: dashboard ? dashboardUri : PROGRESS_WIDGET_URI } },
    },
    async ({ courseId }, extra) => {
      const userId = authInfoOf(extra)?.extra?.userId;
      if (typeof userId !== "string" || userId.length === 0) return typedError("unauthorized");

      const scope = catalog.progressScope(courseId);
      if (!scope) return typedError("not_found");

      // #674: without its index the read degrades to a table scan per question.
      // Anything but a known-valid index refuses before the heavy statement.
      if (attemptsIndexState) {
        let state;
        try {
          state = await attemptsIndexState();
        } catch {
          state = "unknown";
        }
        if (state !== "valid") {
          if (mayWarn()) {
            emitLog({ level: "warn", msg: "attempts_index_not_valid", state });
          }
          return unavailable();
        }
      }

      let log;
      try {
        log = await getUserLatestAttemptsIn(
          userId,
          scope.questions.map((q) => q.id),
        );
      } catch {
        return unavailable();
      }
      if (!validLog(log)) return unavailable();

      const stats = calculateProgressStats(scope.questions, log, scope.domainTitles);
      // The course name and the recommendation are for the view only; the payload
      // the model reads is unchanged.
      const course = catalog.getCourse(courseId);
      const meta = { "ai.mctl.academy/course": { id: courseId, title: course?.title } };
      if (dashboard) {
        const weights = new Map(course?.domains.map((d) => [d.id, d.weight]));
        meta[RECOMMENDATION_META_KEY] = {
          domainId: recommendDomain(stats.domainProgress, weights)?.domainId ?? null,
        };
        // Domain ids, counts and two fixed words, from the same numbers and
        // the course's own domain list, which names a domain without a
        // published question too. `_meta` reaches the host.
        if (planned) {
          meta[PLAN_META_KEY] = { steps: studyPlan(stats.domainProgress, weights, course.domains) };
        }
      }
      return { ...ok({ ...stats, scope: PROGRESS_SCOPE }), _meta: meta };
    },
  );
}
