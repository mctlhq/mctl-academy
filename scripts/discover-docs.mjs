#!/usr/bin/env node
/**
 * Discovery half of the "Nebius Docs Sync" that SOURCES.md and PLAN.md §10
 * describe. Until this script existed only the drift half ran (the weekly
 * Source drift job re-hashes the sources already recorded); nothing ever
 * looked for pages the bank does not cite yet.
 *
 * Four signals, all deterministic, no LLM:
 *
 *   1. New pages: every `.md` page listed in the canonical llms.txt indices
 *      that no content/sources/*.yaml record, no capture-manifest row and no
 *      `ignored:` entry in content/discovery-state.yaml already names.
 *   2. Drifted sources: records whose status is `drifted`, or -- with
 *      --check-live -- whose live bytes no longer hash to the recorded sha256
 *      (a quarantine PR that is not merged yet leaves main saying `current`).
 *      Each is classified with detect-docs-delta.mjs against the snapshot
 *      stored in R2, when credentials are present.
 *   3. Gaps: Mock shortfalls per domain and objectives with fewer published
 *      questions than --min-per-objective, from the content quality report.
 *   4. Stale pins (`stalePinned`): needs_review items whose evidence pins an
 *      old version of a source that is current now (stalePinnedQuestions).
 *      An earlier run re-captured the source but could neither repin nor
 *      rewrite them; without this list no later run would ever see them.
 *
 * With --course <id> the report is scoped to one course, so a manual run can
 * be bounded to what the budget covers: gaps of that course only, and new
 * pages on its primary documentation host (COURSE_PRIMARY_HOST), since a page
 * has no course of its own. Drifted and unreachable sources and index errors
 * stay whole on purpose: the deterministic steps that mark, quarantine and
 * repair drift read the full list, and scoping it would commit out-of-scope
 * demotions while skipping their repair. The watermark is still written from
 * every new page, so scoping never loses a first-seen date.
 *
 * --objective (repeatable, or a comma list; needs --course) narrows the gaps
 * further to those objectives, and with them the ranking of new pages. Every
 * run drops the objectives content/coverage/<course>.yaml holds, and an
 * unscoped run also drops every course with no published question yet: a new
 * course is bootstrapped only by naming it (see resolveScope).
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  isAllowedSourceUrl,
  movedTo,
  loadCourses,
  resolveScope,
  loadSources,
  loadYamlDir,
  stalePinnedQuestions,
  stripAgentFrontMatter,
} from "./lib/content-model.mjs";
import { storeFromEnv, sha256 } from "./lib/snapshot-store.mjs";
import { detectDocsDelta } from "./detect-docs-delta.mjs";
import { qualityReport } from "./content-quality-report.mjs";
import { isMainModule } from "./lib/entry-point.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CONTENT = process.env.ACADEMY_CONTENT_DIR
  ? resolve(process.env.ACADEMY_CONTENT_DIR)
  : join(ROOT, "content");

export const LLMS_INDICES = [
  "https://docs.tokenfactory.nebius.com/llms.txt",
  "https://docs.nebius.com/llms.txt",
  "https://docs.tavily.com/llms.txt",
];
const FETCH_TIMEOUT_MS = 30_000;

/** Kept on every --update-state write so the committed file stays self-describing. */
export const DISCOVERY_STATE_HEADER = `# Watermark for scripts/discover-docs.mjs.
#
# \`seen\` records when a page in the llms.txt indices was first noticed without
# being cited by any source record or capture-manifest row; the discovery
# report proposes older pages before newer ones. \`ignored\` removes a page from
# every future report (marketing pages, changelogs, pages outside the course
# scopes in SOURCES.md) and must say why. Both lists are maintained by the
# Content replenish workflow and reviewed like any other change under content/.
`;

/**
 * What discovery may fetch: an allowlisted page, or one of the indices
 * themselves. An index is not a citable source, and a host's pathPattern
 * (docs.tavily.com admits only scoped `.md` pages) need not admit it, so it is
 * matched by exact URL here rather than widened into the allowlist.
 */
export function isFetchableUrl(url) {
  return LLMS_INDICES.includes(String(url)) || isAllowedSourceUrl(url);
}

export async function fetchText(url) {
  if (!isFetchableUrl(url)) throw new Error(`refusing to fetch ${url}: not on the SOURCES.md allowlist`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { accept: "text/markdown, text/plain, text/html" },
      signal: controller.signal,
    });
    if (!res.ok) {
      // The status rides along so a 404 (page gone) can be told from a 5xx.
      throw Object.assign(new Error(`fetch ${url}: HTTP ${res.status}`), { status: res.status });
    }
    // Same redirect rule as fetchSource() in capture-source.mjs: the final URL
    // must still be inside the allowlist (an index may only land on itself).
    if (!(res.url === url && isFetchableUrl(url)) && !isAllowedSourceUrl(res.url)) {
      throw new Error(`fetch ${url}: redirected to ${res.url}, outside the SOURCES.md allowlist`);
    }
    // And the same moved-page rule: a source URL redirected to a different
    // page is not that source's live text. It is reported, never compared.
    const moved = LLMS_INDICES.includes(String(url)) ? null : movedTo(url, res.url);
    if (moved) {
      throw Object.assign(new Error(`fetch ${url}: redirected to ${moved}, a different page`), {
        status: "moved",
        movedTo: moved,
      });
    }
    return stripAgentFrontMatter(await res.text());
  } finally {
    clearTimeout(timer);
  }
}

/**
 * llms.txt lines look like `- [Title](https://host/path.md): description`.
 * Anything that is not an allowlisted `.md` page is dropped: the index also
 * lists itself and occasionally external links.
 */
export function parseLlmsIndex(text) {
  const pages = [];
  const seen = new Set();
  for (const raw of String(text).split(/\r?\n/)) {
    const m = raw.match(/^\s*-\s*\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)\s*(?::\s*(.*))?$/);
    if (!m) continue;
    const [, title, url, description = ""] = m;
    let host;
    try {
      host = new URL(url).host;
    } catch {
      continue;
    }
    if (!isAllowedSourceUrl(url) || !url.endsWith(".md") || seen.has(url)) continue;
    seen.add(url);
    pages.push({ url, title: title.trim(), description: description.trim(), host });
  }
  return pages;
}

export function loadDiscoveryState(file) {
  if (!existsSync(file)) return { seen: [], ignored: [] };
  const doc = parseYaml(readFileSync(file, "utf8")) ?? {};
  return {
    seen: Array.isArray(doc.seen) ? doc.seen : [],
    ignored: Array.isArray(doc.ignored) ? doc.ignored : [],
  };
}

export function knownUrls(contentDir) {
  const urls = new Set();
  for (const { data } of loadYamlDir(contentDir, "sources")) if (data?.url) urls.add(data.url);
  const manifest = join(contentDir, "capture-manifest.yaml");
  if (existsSync(manifest)) {
    for (const row of parseYaml(readFileSync(manifest, "utf8"))?.sources ?? [])
      if (row?.url) urls.add(row.url);
  }
  return urls;
}

/** Pages in the indices that nothing in content/ names, oldest first-seen first. */
export function newPages({ pages, known, state, today }) {
  const ignored = new Set(state.ignored.map((e) => e.url));
  const firstSeen = new Map(state.seen.map((e) => [e.url, e.first_seen]));
  return pages
    .filter((p) => !known.has(p.url) && !ignored.has(p.url))
    .map((p) => ({ ...p, first_seen: firstSeen.get(p.url) ?? today }))
    .sort((a, b) => a.first_seen.localeCompare(b.first_seen) || a.url.localeCompare(b.url));
}

/**
 * Primary documentation host per course, from the SOURCES.md priority matrix.
 * A page on a course's primary host ranks above one on its secondary host,
 * and a page whose path names an objective with a gap ranks above both.
 */
export const COURSE_PRIMARY_HOST = {
  "agentic-ai-builder": "docs.tokenfactory.nebius.com",
  "ai-cloudops-engineer": "docs.nebius.com",
  "ai-leader": "docs.tokenfactory.nebius.com",
  "physical-ai": "docs.nebius.com",
  "agentic-web-search": "docs.tavily.com",
  "ai-infrastructure-engineer": "docs.nebius.com",
  "ai-solutions-architect": "docs.nebius.com",
  "forward-deployed-ai-engineer": "docs.tokenfactory.nebius.com",
};

export function rankPages(pages, gaps) {
  const hostScore = new Map();
  const slugTokens = new Set();
  for (const g of gaps) {
    const host = COURSE_PRIMARY_HOST[g.course];
    if (host) hostScore.set(host, (hostScore.get(host) ?? 0) + 1);
    for (const token of (g.objective ?? "").split("/").pop()?.split("-") ?? []) {
      if (token.length > 3) slugTokens.add(token);
    }
  }
  const score = (p) => {
    const path = new URL(p.url).pathname.toLowerCase();
    const slugHit = [...slugTokens].some((t) => path.includes(t)) ? 1 : 0;
    return slugHit * 1000 + (hostScore.get(p.host) ?? 0);
  };
  return [...pages].sort(
    (a, b) => score(b) - score(a) || a.first_seen.localeCompare(b.first_seen) || a.url.localeCompare(b.url),
  );
}

/**
 * The gaps a run may act on: objective gaps inside its course's targets, and
 * Mock shortfalls of the domains that hold one of those objectives. A course
 * with no targets -- out of a scoped run, excluded from an unscoped one, or
 * entirely held -- contributes nothing. A null scope keeps everything.
 *
 * @param {object[]} gaps
 * @param {{ targets: Record<string, string[]> } | null} scope
 */
export function scopeGaps(gaps, scope) {
  if (!scope) return gaps;
  return gaps.filter((g) => {
    const targets = scope.targets[g.course];
    if (!targets) return false;
    if (g.kind === "objective") return targets.includes(g.objective);
    return targets.some((o) => o.split("/")[0] === g.domain);
  });
}

export function gapsFrom(report, minPerObjective) {
  const gaps = [];
  for (const course of report) {
    for (const d of course.domains) {
      if (d.mockShortfall > 0) {
        gaps.push({
          course: course.course,
          kind: "mock-shortfall",
          domain: d.id,
          published: d.published,
          needed: d.mockNeeded,
        });
      }
      for (const o of d.objectives) {
        if (o.published < minPerObjective) {
          gaps.push({
            course: course.course,
            kind: "objective",
            objective: `${d.id}/${o.id}`,
            published: o.published,
            needed: minPerObjective,
          });
        }
      }
    }
  }
  return gaps.sort((a, b) => a.published - b.published);
}

/**
 * @param {object} [deps]
 * @param {string} [deps.contentDir]
 * @param {string} [deps.stateFile]
 * @param {number} [deps.maxNew]
 * @param {boolean} [deps.checkLive]
 * @param {number} [deps.minPerObjective]
 * @param {string | null} [deps.course] scope the report to one course id
 * @param {string | string[] | null} [deps.objectives] narrow it to these
 *   `domain-N/<id>` objectives of that course
 * @param {string} [deps.today]
 * @param {(url: string) => Promise<string>} [deps.fetch]
 * @param {{ get(key: string): Promise<string | null> } | null} [deps.store]
 * @param {string[]} [deps.indices]
 * @param {(msg: string) => void} [deps.warn]
 */
export async function discover({
  contentDir = CONTENT,
  stateFile = join(contentDir, "discovery-state.yaml"),
  maxNew = 3,
  checkLive = false,
  minPerObjective = 3,
  course = null,
  objectives = null,
  today = new Date().toISOString().slice(0, 10),
  fetch = fetchText,
  store = storeFromEnv(),
  indices = LLMS_INDICES,
  warn = (msg) => console.warn(`::warning::${msg}`),
} = {}) {
  const courses = loadCourses(contentDir);
  // An unknown course or objective, objectives without a course, or a
  // malformed coverage file throws (resolveScope): "nothing to do for a course
  // that does not exist" must not read as a quiet week, and a hold that
  // cannot be read must not read as "no holds".
  const scope = resolveScope({ contentDir, course, objectives, courses });
  const state = loadDiscoveryState(stateFile);
  const known = knownUrls(contentDir);
  const pages = [];
  const indexErrors = [];
  for (const index of indices) {
    try {
      pages.push(...parseLlmsIndex(await fetch(index)));
    } catch (e) {
      warn(`index ${index} unavailable: ${e.message}`);
      indexErrors.push({ index, message: e.message });
    }
  }
  if (indices.length && indexErrors.length === indices.length) {
    throw new Error(`no llms.txt index could be fetched: ${indexErrors.map((e) => e.index).join(", ")}`);
  }
  const fresh = newPages({ pages, known, state, today });

  const drifted = [];
  const unreachable = [];
  for (const { data } of loadYamlDir(contentDir, "sources")) {
    if (!data?.id || data.status === "deprecated") continue;
    let live = null;
    let liveSha = null;
    if (checkLive || data.status === "drifted") {
      try {
        live = await fetch(data.url);
        liveSha = sha256(Buffer.from(live, "utf8"));
      } catch (e) {
        // A record already marked drifted is drifted whether or not the live
        // page answers today; only the delta classification needs the fetch.
        // A record marked current is not marked drifted on a failed fetch (a
        // bad minute at the docs site is not drift), but the failure is part
        // of the report: a 404 in particular means the cited page is gone,
        // the strongest drift signal there is.
        unreachable.push({ id: data.id, url: data.url, status: e.status ?? null, message: e.message });
        if (data.status === "drifted") {
          warn(`${data.id}: live fetch failed (${e.message}); reported as drifted, delta not classified`);
        } else {
          warn(`${data.id}: live fetch failed (${e.message}); reported as unreachable, not marked drifted`);
          continue;
        }
      }
    }
    const isDrifted = data.status === "drifted" || (liveSha !== null && liveSha !== data.sha256);
    if (!isDrifted) continue;
    const entry = {
      id: data.id,
      url: data.url,
      title: data.title,
      objectives: data.objectives ?? [],
      recordedStatus: data.status ?? "current",
      oldSha: data.sha256,
      newSha: liveSha,
      classification: "unknown",
      summary: "",
    };
    if (store && live !== null) {
      let old = null;
      try {
        old = await store.get(data.snapshot?.key ?? data.sha256);
      } catch (e) {
        warn(`${data.id}: snapshot read failed (${e.message}); delta not classified`);
      }
      if (old === null) warn(`${data.id}: snapshot ${data.sha256} unavailable; delta not classified`);
      else {
        const delta = detectDocsDelta({
          oldText: old,
          newText: live,
          sourceId: data.id,
          objectives: entry.objectives,
        });
        entry.classification = delta.classification;
        entry.summary = delta.summary;
        entry.addedLines = delta.addedLines.length;
        entry.removedLines = delta.removedLines.length;
      }
    } else if (!store) warn(`${data.id}: no R2 credentials; delta not classified`);
    drifted.push(entry);
  }

  // Whole on every run, like `drifted`: a scoped run lists other courses'
  // stale-pinned items too, and the author-phase guard is what keeps it from
  // rewriting them. Throws when a question or source file cannot be read.
  const stalePinned = stalePinnedQuestions(contentDir);

  const report = qualityReport({
    courses,
    sources: loadSources(contentDir),
    questions: loadYamlDir(contentDir, "questions").map((e) => e.data),
  });
  const gaps = scopeGaps(
    gapsFrom(course ? report.filter((c) => c.course === course) : report, minPerObjective),
    scope,
  );

  // Pages carry no course of their own; the course's primary host is the
  // proxy. `fresh` stays whole for the watermark below.
  if (course && !COURSE_PRIMARY_HOST[course]) {
    warn(`course ${course} has no primary host in COURSE_PRIMARY_HOST; no new page can be offered for it`);
  }
  const candidatesNew = course ? fresh.filter((p) => p.host === COURSE_PRIMARY_HOST[course]) : fresh;
  const selectedNew = rankPages(candidatesNew, gaps).slice(0, maxNew);
  const result = {
    generated_at: new Date().toISOString(),
    course,
    // What the run authors against, from the same course map, coverage holds
    // and published counts the author job re-reads into _run/limits.json.
    objectives: scope.objectives,
    held: scope.held,
    excluded: scope.excluded,
    empty:
      selectedNew.length === 0 &&
      drifted.length === 0 &&
      stalePinned.length === 0 &&
      gaps.length === 0 &&
      indexErrors.length === 0 &&
      unreachable.length === 0,
    newPages: selectedNew,
    newPagesTotal: candidatesNew.length,
    drifted,
    stalePinned,
    unreachable,
    indexErrors,
    gaps,
  };
  result.summary = summarize(result);

  // Prune the watermark to what can still influence a report: pages the
  // indices still list and nothing cites or ignores. When an index failed its
  // pages are absent from `listed`, so keep every entry rather than lose real
  // first-seen dates to an outage.
  const listed = new Set(pages.map((p) => p.url));
  const ignoredUrls = new Set(state.ignored.map((e) => e.url));
  const freshUrls = new Set(fresh.map((p) => p.url));
  const kept = state.seen.filter(
    (e) =>
      !freshUrls.has(e.url) &&
      !known.has(e.url) &&
      !ignoredUrls.has(e.url) &&
      (indexErrors.length > 0 || listed.has(e.url)),
  );
  const nextState = {
    seen: [...kept, ...fresh.map((p) => ({ url: p.url, first_seen: p.first_seen }))],
    ignored: state.ignored,
  };
  return { result, nextState, stateFile };
}

export function summarize({
  course = null,
  objectives = null,
  held = {},
  excluded = [],
  newPages,
  newPagesTotal,
  drifted,
  stalePinned = [],
  gaps,
  unreachable = [],
  indexErrors = [],
}) {
  const lines = [];
  if (course)
    lines.push(
      `Scoped to course ${course}: its gaps and pages on its primary host only; drift is reported whole.`,
      "",
    );
  if (course && objectives) lines.push(`Target objectives (${objectives.length}): ${objectives.join(", ")}`);
  for (const [id, list] of Object.entries(held))
    lines.push(`Held in ${id}, not authored: ${list.join(", ")}`);
  if (excluded.length) {
    lines.push(`Not authored without an explicit course (no published question yet): ${excluded.join(", ")}`);
  }
  if ((course && objectives) || Object.keys(held).length || excluded.length) lines.push("");
  if (indexErrors.length) {
    lines.push(`## Index errors (${indexErrors.length}) — the new-page count below is incomplete`);
    for (const e of indexErrors) lines.push(`- ${e.index}: ${e.message}`);
    lines.push("");
  }
  if (unreachable.length) {
    lines.push(`## Unreachable sources (${unreachable.length})`);
    for (const u of unreachable)
      lines.push(
        `- ${u.id}${u.status === 404 ? " [page gone: HTTP 404]" : u.status === "moved" ? " [page moved]" : ""}: ${u.message}`,
      );
    lines.push("");
  }
  lines.push(`## New pages (${newPages.length} of ${newPagesTotal} not yet cited)`);
  for (const p of newPages) {
    lines.push(
      `- ${p.title}: ${p.url}${p.description ? ` — ${p.description}` : ""} (first seen ${p.first_seen})`,
    );
  }
  if (!newPages.length) lines.push("- none");
  lines.push("", `## Drifted sources (${drifted.length})`);
  for (const d of drifted) lines.push(`- ${d.id} [${d.classification}] ${d.summary || d.url}`);
  if (!drifted.length) lines.push("- none");
  const staleCount = new Set(stalePinned.flatMap((s) => s.question_ids)).size;
  lines.push("", `## Stale-pinned quarantined items (${staleCount})`);
  for (const s of stalePinned) lines.push(`- ${s.source_id}: ${s.question_ids.join(", ")}`);
  if (!stalePinned.length) lines.push("- none");
  lines.push("", `## Gaps (${gaps.length})`);
  for (const g of gaps) {
    lines.push(
      g.kind === "mock-shortfall"
        ? `- ${g.course} ${g.domain}: Mock needs ${g.needed}, ${g.published} published`
        : `- ${g.course} ${g.objective}: ${g.published} published, target ${g.needed}`,
    );
  }
  if (!gaps.length) lines.push("- none");
  return lines.join("\n");
}

function parseArgs(argv) {
  const opts = {
    out: null,
    maxNew: 3,
    checkLive: false,
    updateState: false,
    minPerObjective: 3,
    course: null,
    objectives: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--out") opts.out = value();
    else if (a === "--max-new") opts.maxNew = Number(value());
    else if (a === "--min-per-objective") opts.minPerObjective = Number(value());
    else if (a === "--course") opts.course = value();
    else if (a === "--objective") opts.objectives.push(...value().split(","));
    else if (a === "--check-live") opts.checkLive = true;
    else if (a === "--update-state") opts.updateState = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!Number.isInteger(opts.maxNew) || opts.maxNew < 0)
    throw new Error("--max-new must be a non-negative integer");
  if (!Number.isInteger(opts.minPerObjective) || opts.minPerObjective < 0) {
    throw new Error("--min-per-objective must be a non-negative integer");
  }
  return opts;
}

if (isMainModule(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const { result, nextState, stateFile } = await discover(opts);
    if (opts.out) writeFileSync(opts.out, JSON.stringify(result, null, 2) + "\n");
    if (opts.updateState) writeFileSync(stateFile, DISCOVERY_STATE_HEADER + stringifyYaml(nextState));
    console.log(result.summary);
    console.log(`\nempty=${result.empty}`);
  } catch (e) {
    console.error(`discover-docs: ${e.message}`);
    process.exit(1);
  }
}
