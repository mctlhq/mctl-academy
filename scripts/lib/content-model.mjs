/**
 * Shared, dependency-free read model over content/.
 *
 * One definition of "may this question be shown to a learner", used by both
 * halves of the gate:
 *
 *   1. scripts/validate-content.mjs — rejects a repository state that claims a
 *      question is published while its evidence says otherwise.
 *   2. scripts/build-content-bundle.mjs — refuses to emit such a question into
 *      the client bundle even if the lint were somehow bypassed.
 *
 * That duplication is deliberate (defense in depth), but the *rule* is not
 * duplicated: both import isEligibleForBundle from here. Learner safety is
 * therefore a build-time property of client/src/content-bundle.json, and no
 * application code re-evaluates evidence state at runtime.
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parseDocument, parse as parseYaml } from "yaml";
import { reviewProblems } from "./question-review.mjs";

/** Source states that permanently disqualify anything citing them. */
export const UNUSABLE_SOURCE_STATUSES = new Set(["drifted", "deprecated"]);

/**
 * Documentation content may cite, as a host plus a path prefix. Mirrors the
 * SOURCES.md allowlist; the lint, the capture and discovery scripts and the
 * generated-artefact contract all read it from here so they cannot drift. The
 * prefix keeps a shared host such as huggingface.co to the one documentation
 * tree whose retention terms were reviewed. An entry with a `pathPattern`
 * must also match it in full: the nebius-physical-ai repository is read only
 * at a pinned commit and only from its guide and cookbook pages, because the
 * same tree also holds run evidence, dated results and internal plans.
 */
export const ALLOWED_SOURCES = [
  {
    host: "raw.githubusercontent.com",
    pathPrefix: "/temporalio/documentation/",
    // Only the reviewed pages at the reviewed revision (SOURCES.md).
    pathPattern:
      /^\/temporalio\/documentation\/2e888d25e0fb671248708659e5b8cfa31ca94918\/(docs\/encyclopedia\/activities\/activity-definition\.mdx|docs\/encyclopedia\/workflow\/workflow-execution\/workflow-execution\.mdx|docs\/encyclopedia\/detecting-activity-failures\.mdx|docs\/encyclopedia\/retry-policies\.mdx|docs\/design-patterns\/saga-pattern\.mdx|docs\/design-patterns\/approval\.mdx|docs\/guides\/reliable-document-approvals\.mdx)$/,
    pinned: { repo: "temporalio/documentation", branch: "main" },
    // Stored beside every snapshot; see licenseFilesFor().
    licenseFiles: [
      { name: "LICENSE.md", sha256: "e807d852b395ebd320881f256ac22d15631e0004617fbf8b3450e04651fa0b7a" },
    ],
  },
  {
    host: "raw.githubusercontent.com",
    pathPrefix: "/dapr/docs/",
    // Only the reviewed pages at the reviewed revision (SOURCES.md).
    pathPattern:
      /^\/dapr\/docs\/f113ad0619f0161b273f956da904dde8c97927fd\/(daprdocs\/content\/en\/developing-applications\/building-blocks\/state-management\/howto-outbox\.md|daprdocs\/content\/en\/developing-applications\/building-blocks\/workflow\/workflow-patterns\.md|daprdocs\/content\/en\/operations\/resiliency\/policies\/retries\/retries-overview\.md)$/,
    pinned: { repo: "dapr/docs", branch: "v1.19" },
    // Stored beside every snapshot; see licenseFilesFor().
    licenseFiles: [
      { name: "LICENSE", sha256: "0b9cab20a5e2ae7e44f40a5ee6b8416f12d2135a547f9fef00e5b61f8d5be99a" },
    ],
  },
  {
    host: "raw.githubusercontent.com",
    pathPrefix: "/google/adk-docs/",
    // Only the reviewed pages at the reviewed revision (SOURCES.md).
    pathPattern:
      /^\/google\/adk-docs\/dfe55a07cf7e73ecfbfe6e181ec4ed9d1ba321b8\/(docs\/agents\/index\.md|docs\/workflows\/index\.md|docs\/agents\/workflow-agents\/index\.md|docs\/agents\/workflow-agents\/sequential-agents\.md|docs\/tools-custom\/confirmation\.md)$/,
    pinned: { repo: "google/adk-docs", branch: "main" },
    // Stored beside every snapshot; see licenseFilesFor().
    licenseFiles: [
      { name: "LICENSE", sha256: "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30" },
    ],
  },
  {
    host: "raw.githubusercontent.com",
    pathPrefix: "/envoyproxy/envoy/",
    // Only the reviewed pages at the reviewed revision (SOURCES.md).
    pathPattern:
      /^\/envoyproxy\/envoy\/7ba34ecb8749e10217dd457ba5a1815f596f04b3\/(docs\/root\/intro\/arch_overview\/upstream\/circuit_breaking\.rst|docs\/root\/intro\/arch_overview\/operations\/overload_manager\.rst|docs\/root\/configuration\/operations\/overload_manager\/overload_manager\.rst)$/,
    pinned: { repo: "envoyproxy/envoy", branch: "main" },
    // Stored beside every snapshot; see licenseFilesFor().
    licenseFiles: [
      { name: "LICENSE", sha256: "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30" },
      { name: "NOTICE", sha256: "329d90738f1ee3633da8e7439ea6f9624ec6274a9cbd72437aafa0e8df9de32e" },
    ],
  },
  {
    host: "raw.githubusercontent.com",
    pathPrefix: "/argoproj/argo-rollouts/",
    // Only the reviewed pages at the reviewed revision (SOURCES.md).
    pathPattern:
      /^\/argoproj\/argo-rollouts\/0c1c2cd923e07bb3b64cd8f3c0d61d8a66198d32\/(docs\/features\/analysis\.md|docs\/features\/canary\/index\.md)$/,
    pinned: { repo: "argoproj/argo-rollouts", branch: "master" },
    // Stored beside every snapshot; see licenseFilesFor().
    licenseFiles: [
      { name: "LICENSE", sha256: "c996fc213c94f4a4a838407d355b081226caa7b103a4f239bb87fb8f1d8e3a60" },
    ],
  },
  { host: "docs.tokenfactory.nebius.com", pathPrefix: "/" },
  { host: "docs.nebius.com", pathPrefix: "/" },
  { host: "huggingface.co", pathPrefix: "/docs/lerobot/" },
  {
    host: "docs.tavily.com",
    pathPrefix: "/",
    // The API, SDK, best-practice and example pages only. Third-party
    // integration and partnership pages, machine payments and the changelog
    // are outside the reviewed scope (SOURCES.md).
    pathPattern:
      /^\/((agents|index)\.md|faq\/[a-z0-9-]+\.md|documentation\/(?!(integrations|partnerships|machine-payments)(\/|\.md$))[a-z0-9-]+(\/[a-z0-9-]+)*\.md|sdk\/(python|javascript)\/[a-z0-9-]+\.md|examples\/[a-z0-9-]+(\/[a-z0-9-]+)*\.md)$/,
  },
  {
    host: "raw.githubusercontent.com",
    pathPrefix: "/nebius/nebius-physical-ai/",
    pathPattern:
      /^\/nebius\/nebius-physical-ai\/[0-9a-f]{40}\/docs\/(quickstart\.md|workbench\/(guides|cookbooks)\/[a-z0-9-]+\.md|workbench\/composing-cloud-and-token-factory\.md)$/,
    // GitHub serves every commit in a fork network under the parent's path,
    // so a SHA in the URL does not show the parent published it. Capture
    // checks the commit is on this branch of this repository.
    pinned: { repo: "nebius/nebius-physical-ai", branch: "main" },
  },
];

/**
 * Whether a URL is inside the allowlist: HTTPS, no credentials or explicit
 * port, and under an allowlisted prefix. The WHATWG parser has already
 * resolved `..` and `%2e%2e` segments, so a prefix match cannot be escaped.
 */
export function isAllowedSourceUrl(value) {
  let url;
  try {
    url = value instanceof URL ? value : new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  return ALLOWED_SOURCES.some(
    (s) =>
      url.hostname === s.host &&
      url.pathname.startsWith(s.pathPrefix) &&
      (!s.pathPattern || s.pathPattern.test(url.pathname)),
  );
}

/**
 * The page a fetch actually landed on, when a redirect took it to a different
 * document than the one requested; null when it is the same page.
 *
 * `fetch` follows redirects, and every check downstream is a check of the
 * bytes, not of their address: a docs site that retires a page and redirects
 * its URL to a hub or an API reference served a different, perfectly valid
 * page, the capture stored it under the old record as a routine re-capture,
 * and the record kept saying `current` (src-tv-hybrid-research ->
 * examples/hub.md, src-tv-tut-map -> endpoint/map.md, 14.11). So a move is a
 * finding in its own right, never a re-capture.
 *
 * The same page is the same host and path, ignoring a trailing slash and the
 * `.md` twin suffix (a site may answer `/x.md` from `/x` or the reverse).
 * Query and fragment are ignored: no allowlisted page is addressed by them.
 */
export function movedTo(requested, landed) {
  let a;
  let b;
  try {
    a = new URL(requested);
    b = new URL(landed);
  } catch {
    // An unparseable final URL is not the requested page; say so rather
    // than treat "could not compare" as "same page".
    return String(landed);
  }
  const page = (u) => `${u.hostname}${u.pathname.replace(/\/+$/, "").replace(/\.md$/, "")}`;
  return page(a) === page(b) ? null : b.href;
}

/**
 * The repository commit an allowlisted URL is pinned to, or null for an
 * entry that is not commit-pinned. The SHA is the path segment right after
 * the repository, which `pathPattern` has already constrained to 40 hex.
 */
export function pinnedCommitOf(value) {
  if (!isAllowedSourceUrl(value)) return null;
  const url = value instanceof URL ? value : new URL(value);
  const entry = ALLOWED_SOURCES.find(
    (s) => s.pinned && url.hostname === s.host && url.pathname.startsWith(s.pathPrefix),
  );
  if (!entry) return null;
  const sha = url.pathname.slice(entry.pathPrefix.length).split("/")[0];
  return { repo: entry.pinned.repo, branch: entry.pinned.branch, sha };
}

/**
 * The license files that must be retained with a snapshot of this URL: name,
 * upstream address at the same pinned commit, and the reviewed SHA-256 of its
 * bytes. Null when the entry requires none.
 */
export function licenseFilesFor(value) {
  const pin = pinnedCommitOf(value);
  if (!pin) return null;
  const entry = ALLOWED_SOURCES.find((s) => s.licenseFiles && s.pinned.repo === pin.repo);
  if (!entry) return null;
  return entry.licenseFiles.map(({ name, sha256 }) => ({
    name,
    sha256,
    url: `https://raw.githubusercontent.com/${pin.repo}/${pin.sha}/${name}`,
  }));
}

/**
 * Why a record's `license` list is not acceptable, or null. The list must be
 * exactly the reviewed one: every required file once with its reviewed hash
 * and nothing else. A missing, repeated, extra or different entry is refused,
 * so a record cannot claim a notice it did not retain.
 */
export function licenseProblem(source) {
  const entries = (list) => (list ?? []).map((l) => `${l.name} ${l.sha256}`).sort();
  const required = licenseFilesFor(source.url) ?? [];
  if (entries(source.license).join() === entries(required).join()) return null;
  const names = required.map((f) => f.name).join(", ") || "none";
  return `license list must be exactly the reviewed files (${names}) with their reviewed hashes`;
}

/**
 * Where independent review receipts live, relative to a content directory:
 * docs/content/*-review.json beside the real tree, overridable for fixtures.
 */
export function defaultReviewDir(contentDir) {
  return process.env.ACADEMY_REVIEW_DIR ?? join(contentDir, "..", "docs", "content");
}

// The id pattern of content/schemas/question.schema.json.
const QUESTION_ID = /^q-[a-z0-9]{12}$/;

/**
 * Committed review receipts keyed by `${reviewer}|${question id}`.
 *
 * CONTENT-POLICY.md requires item-level decisions and the reviewed fingerprint
 * to be recorded in a committed audit. The promotion CLI checks the receipt at
 * promotion time, but nothing would stop a PR from writing
 * `reviewed.by: agent:<name>` plus a locally computed fingerprint straight into
 * the YAML. Loading the receipts here, behind the shared model, makes the
 * committed record the thing that counts for both halves of the gate.
 *
 * A key that appears more than once, in one file or across files, is poisoned
 * rather than resolved last-write-wins: the promotion CLI refuses ambiguous
 * decisions and so does this loader, otherwise a recorded rejection could be
 * overridden by appending an approval.
 */
export function loadReviewReceipts(reviewDir, onError = null, { required = false } = {}) {
  const receipts = new Map();
  const seen = new Set();
  const conflicts = new Set();
  if (!required && !existsSync(reviewDir)) return receipts;
  for (const f of readdirSync(reviewDir)
    .filter((name) => name.endsWith("-review.json"))
    .sort()) {
    const file = join(reviewDir, f);
    let receipt;
    try {
      receipt = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      if (onError) onError(file, `unreadable review receipt: ${e.message}`);
      continue;
    }
    if (typeof receipt?.reviewer !== "string" || !Array.isArray(receipt.questions)) {
      if (onError) onError(file, "review receipt must name a reviewer and list reviewed questions");
      continue;
    }
    for (const entry of receipt.questions) {
      // A blank or mistyped id approves nothing, and nothing else would say so.
      if (typeof entry?.id !== "string" || !QUESTION_ID.test(entry.id)) {
        if (onError) onError(file, "review receipt entry names no question id");
        continue;
      }
      // An entry with no decision or no fingerprint records no review: reading
      // it as "not approved" would quietly withhold the question it names.
      if (typeof entry.approved !== "boolean" || !SHA256_HEX.test(String(entry.content_sha256))) {
        if (onError) onError(file, `review receipt entry for ${entry.id} has no decision or fingerprint`);
        continue;
      }
      const key = `${receipt.reviewer}|${entry.id}`;
      if (seen.has(key)) {
        conflicts.add(key);
        // A policy conflict in files that were read, not a failed read.
        const msg = `more than one receipt entry for ${entry.id} by ${receipt.reviewer}`;
        if (onError) onError(file, msg, { policy: true });
        continue;
      }
      seen.add(key);
      receipts.set(key, entry);
    }
  }
  for (const key of conflicts) receipts.delete(key);
  return receipts;
}

/**
 * Why an agent approval is not backed by the committed receipts. Empty when it
 * is, or when the approval is not an agent's (human approvals carry no receipt).
 */
export function receiptProblems(question, receipts) {
  const review = question?.reviewed;
  if (!review?.by?.startsWith("agent:")) return [];
  if (!(receipts instanceof Map)) return ["agent approval cannot be checked: no review receipts were loaded"];
  const receipt = receipts.get(`${review.by}|${question.id}`);
  if (!receipt) {
    return [
      `approved by ${review.by} without a committed review receipt for ${question.id} — ` +
        "the independent reviewer's decision must be recorded under docs/content/*-review.json",
    ];
  }
  if (receipt.approved !== true)
    return [`the committed receipt for ${question.id} by ${review.by} is not an approval`];
  if (receipt.content_sha256 !== review.content_sha256) {
    return [`the committed receipt for ${question.id} by ${review.by} is for a different revision`];
  }
  return [];
}

/**
 * Reads every *.yaml in content/<dir>, returning { file, name, data } records.
 * A file that will not parse is reported through onError rather than thrown,
 * so a single broken file cannot hide the rest of the tree from the lint.
 *
 * A missing directory reads as empty unless `required`, which makes it throw.
 * `onList` receives the file names of the one listing that is then loaded, so a
 * caller can compare what was listed with what was loaded.
 */
export function loadYamlDir(contentDir, dir, onError = null, { required = false, onList = null } = {}) {
  const path = join(contentDir, dir);
  if (!required && !existsSync(path)) return [];
  const names = readdirSync(path)
    .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
    .sort();
  onList?.(names);
  return names
    .map((f) => {
      const file = `content/${dir}/${f}`;
      try {
        const data = parseYaml(readFileSync(join(path, f), "utf8"));
        if (!data && onError) onError(file, "empty document");
        return { file, name: f, data };
      } catch (e) {
        if (onError) onError(file, `unparseable YAML: ${e.message}`);
        return null;
      }
    })
    .filter((entry) => entry && entry.data);
}

/** Canonical course metadata, keyed by course id. */
export function loadCourses(contentDir, onError = null, { required = false } = {}) {
  const courses = new Map();
  for (const { file, data } of loadYamlDir(contentDir, "courses", onError, { required })) {
    // The last file would win silently, and hide or expose a course.
    if (!data?.id) onError?.(file, "course record has no id");
    else if (courses.has(data.id)) onError?.(file, `duplicate course id ${data.id}`);
    else courses.set(data.id, data);
  }
  return courses;
}

/**
 * `domain-N/objective` ids of one course. Throws on an unknown course: an
 * unknown id must fail loudly, never read as "this course has no objectives".
 */
export function courseObjectives(courses, courseId) {
  const course = courses.get(courseId);
  if (!course) {
    throw new Error(`unknown course "${courseId}"; known: ${[...courses.keys()].join(", ") || "none"}`);
  }
  const set = new Set();
  for (const d of course.domains ?? []) for (const o of d.objectives ?? []) set.add(`${d.id}/${o.id}`);
  return set;
}

/** A `domain-N/<objective>` id as the course maps and question files spell it. */
export const OBJECTIVE_ID = /^domain-[1-9][0-9]*\/[a-z0-9][a-z0-9-]{1,62}$/;

/**
 * A comma-separated list (a workflow input) or an array, as distinct trimmed
 * entries. Empty entries are dropped, so "" and [] both mean "none given".
 *
 * @param {string | string[] | null | undefined} value
 * @returns {string[]}
 */
export function splitObjectives(value) {
  const list = Array.isArray(value) ? value : String(value ?? "").split(",");
  return [...new Set(list.map((s) => String(s).trim()).filter(Boolean))];
}

/**
 * Objectives of one course held back from authoring, read from
 * content/coverage/<course>.yaml (`objectives: [{ id, status: open|held }]`).
 *
 * The file is optional: its absence is the one documented "no holds". A file
 * that is present but cannot be read, or whose entries do not name an
 * objective of this course with a known status, throws -- a hold that cannot
 * be read must not quietly turn into "author everything".
 *
 * @param {string} contentDir
 * @param {string} courseId
 * @param {Set<string>} known  the course's `domain-N/<id>` objectives
 * @returns {Set<string>}
 */
export function coverageHolds(contentDir, courseId, known) {
  const file = join(contentDir, "coverage", `${courseId}.yaml`);
  const label = `content/coverage/${courseId}.yaml`;
  if (!existsSync(file)) return new Set();
  let doc;
  try {
    doc = parseYaml(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`${label}: unreadable: ${e.message}`);
  }
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.objectives)) {
    throw new Error(`${label}: expected a mapping with an objectives list`);
  }
  // Extra keys (schema_version, reviewed_at, strength, sources, ...) are the
  // coverage plan's own business; a course_id, when given, must be this one.
  if (doc.course_id !== undefined && doc.course_id !== courseId) {
    throw new Error(`${label}: course_id ${JSON.stringify(doc.course_id)} does not match ${courseId}`);
  }
  const held = new Set();
  for (const [i, entry] of doc.objectives.entries()) {
    const id = entry?.id;
    if (typeof id !== "string" || !OBJECTIVE_ID.test(id)) {
      throw new Error(`${label}: objectives[${i}] has no domain-N/<id> id`);
    }
    if (!known.has(id)) throw new Error(`${label}: ${id} is not an objective of ${courseId}`);
    if (entry.status === "held") held.add(id);
    else if (entry.status !== "open") {
      throw new Error(`${label}: ${id} has status ${JSON.stringify(entry.status)}, expected open or held`);
    }
  }
  return held;
}

/**
 * Published questions per course id, for the unscoped-run rule below. Every
 * question file must be read: a file that does not parse, or a published item
 * that names no course, could be the one published question a course has, so
 * either throws instead of being counted as zero.
 *
 * @param {string} contentDir
 * @returns {Map<string, number>}
 */
export function publishedCounts(contentDir) {
  const problems = [];
  const entries = loadYamlDir(contentDir, "questions", (file, why) => problems.push(`${file}: ${why}`));
  if (problems.length) {
    throw new Error(`published counts cannot be computed: ${problems.join("; ")}`);
  }
  const counts = new Map();
  for (const { file, data } of entries) {
    if (data?.status !== "published") continue;
    if (typeof data.course_id !== "string" || !data.course_id) {
      throw new Error(`published counts cannot be computed: ${file} is published but names no course_id`);
    }
    counts.set(data.course_id, (counts.get(data.course_id) ?? 0) + 1);
  }
  return counts;
}

/**
 * The objective scope of a replenish run, as `targets`: course id -> the
 * objectives that run may author for.
 *
 * Scoped (a course): a course alone targets every open objective of that
 * course, a course plus objectives exactly those. Objectives without a course,
 * an unknown course or objective, an explicitly requested held objective, or a
 * course whose objectives are all held each throw: every one of them would
 * otherwise become a run that authors something other than what was asked.
 *
 * Unscoped (the weekly schedule): every course that already has a published
 * question, minus its held objectives. A course with none -- a new course
 * whose bootstrap needs the owner's go -- is `excluded`: its zero-question
 * objectives would otherwise win every gap ranking and be authored unasked. It
 * can only be authored for by naming it in `course`.
 *
 * @param {object} args
 * @param {string} args.contentDir
 * @param {string | null} [args.course]
 * @param {string | string[] | null} [args.objectives]
 * @param {Map<string, object>} [args.courses]
 * @returns {{
 *   course: string | null,
 *   objectives: string[] | null,
 *   targets: Record<string, string[]>,
 *   held: Record<string, string[]>,
 *   excluded: string[],
 * }}
 */
export function resolveScope({ contentDir, course = null, objectives = null, courses = null }) {
  const wanted = splitObjectives(objectives);
  const all = courses ?? loadCourses(contentDir);
  if (!course) {
    if (wanted.length) throw new Error("objectives need a course: give the course they belong to");
    const counts = publishedCounts(contentDir);
    const scope = { course: null, objectives: null, targets: {}, held: {}, excluded: [] };
    for (const id of [...all.keys()].sort()) {
      // An independent track is never acquired by an unscoped run, even once it
      // has a published question: it takes an explicit `course` input.
      if (!(counts.get(id) > 0) || all.get(id)?.track === "independent") {
        scope.excluded.push(id);
        continue;
      }
      const known = courseObjectives(all, id);
      const held = coverageHolds(contentDir, id, known);
      if (held.size) scope.held[id] = [...held].sort();
      const open = [...known].filter((o) => !held.has(o)).sort();
      if (open.length) scope.targets[id] = open;
    }
    return scope;
  }
  const known = courseObjectives(all, course);
  const held = coverageHolds(contentDir, course, known);
  let target;
  if (wanted.length) {
    const unknown = wanted.filter((o) => !OBJECTIVE_ID.test(o) || !known.has(o));
    if (unknown.length) throw new Error(`not objectives of ${course}: ${unknown.join(", ")}`);
    const asked = wanted.filter((o) => held.has(o));
    if (asked.length) {
      throw new Error(`held in content/coverage/${course}.yaml, not authorable: ${asked.join(", ")}`);
    }
    target = [...wanted].sort();
  } else {
    target = [...known].filter((o) => !held.has(o)).sort();
    if (!target.length) throw new Error(`every objective of ${course} is held; nothing to author`);
  }
  return {
    course,
    objectives: target,
    targets: { [course]: target },
    held: held.size ? { [course]: [...held].sort() } : {},
    excluded: [],
  };
}

/** Sources keyed by id, for evidence resolution. */
export function loadSources(contentDir, onError = null, { required = false } = {}) {
  const sources = new Map();
  for (const { file, data } of loadYamlDir(contentDir, "sources", onError, { required })) {
    // A citation is a string: a record keyed by anything else is never found.
    if (typeof data.id !== "string" || !data.id) onError?.(file, "source record has no string id");
    else if (sources.has(data.id)) onError?.(file, `duplicate source id ${data.id}`);
    else sources.set(data.id, data);
  }
  return sources;
}

/**
 * The single eligibility rule.
 *
 * A question may enter the published client bundle only when every one of
 * these holds. Anything else — draft, needs_review, retired, an unresolvable
 * citation, an unsnapshotted source, a drifted or deprecated source — is
 * withdrawn at build time, which is the only withdrawal mechanism this
 * project has: mark the source, rebuild, deploy.
 *
 * Returns the reasons rather than a bare boolean so both callers can say
 * *why* an item was rejected.
 */
export function checkBundleEligibility(question, sourcesById, receipts = null) {
  const reasons = [];

  if (question?.status !== "published") {
    reasons.push(`status is ${question?.status ?? "missing"}, not published`);
  }
  if (question?.status === "published") {
    reasons.push(...reviewProblems(question));
    reasons.push(...receiptProblems(question, receipts));
  }

  const evidence = Array.isArray(question?.evidence) ? question.evidence : [];
  if (evidence.length === 0) {
    reasons.push("has no evidence citation");
  }

  for (const ev of evidence) {
    const source = sourcesById.get(ev?.source_id);
    if (!source) {
      reasons.push(`cites unknown source ${ev?.source_id}`);
      continue;
    }
    if (!source.snapshot) {
      reasons.push(`source ${source.id} has no snapshot to verify against`);
    }
    if (UNUSABLE_SOURCE_STATUSES.has(source.status)) {
      reasons.push(`source ${source.id} is ${source.status}`);
    }
  }

  return { eligible: reasons.length === 0, reasons };
}

/**
 * The options and sources of a question as the bundle carries them, in YAML order. One mapping for the bundle builder
 * and the content lint, so the MCP pilot's disclosure digest (shared/mcp-pilot-allowlist.mjs) that the lint checks is
 * computed over exactly what the server's bank holds.
 *
 * @param {any} question a validated question
 * @param {Map<string, any>} sourcesById
 * @returns {{ options: Array<{ id: string, text: string, correct: boolean, explanation: string }>,
 *   sources: Array<{ title: string, url: string, excerpt: string }> }}
 */
export function bundleOptionsAndSources(question, sourcesById) {
  return {
    sources: question.evidence.map((ev) => {
      const src = sourcesById.get(ev.source_id);
      // Eligibility already guarantees this resolves; the throw names the id so
      // a future loosening of that rule fails loudly instead of as a TypeError.
      if (!src) throw new Error(`${question.id}: eligible question cites unknown source ${ev.source_id}`);
      return { title: src.title, url: src.url, excerpt: ev.excerpt };
    }),
    options: question.options.map((o) => ({
      id: o.id,
      text: o.text,
      correct: o.correct,
      explanation: o.explanation,
    })),
  };
}

export function isEligibleForBundle(question, sourcesById, receipts = null) {
  return checkBundleEligibility(question, sourcesById, receipts).eligible;
}

/**
 * Splits content/questions into what ships and what does not, with the reason
 * for every exclusion. The bundle builder emits `eligible`; the lint uses the
 * same call to report a published question whose evidence disagrees.
 */
export function partitionQuestions(
  contentDir,
  onError = null,
  reviewDir = defaultReviewDir(contentDir),
  { requireInputs = false } = {},
) {
  const sourcesById = loadSources(contentDir, onError, { required: requireInputs });
  const receipts = loadReviewReceipts(reviewDir, onError, { required: requireInputs });
  let listed = 0;
  const entries = loadYamlDir(contentDir, "questions", onError, {
    required: requireInputs,
    onList: (names) => (listed = names.length),
  });

  const eligible = [];
  const excluded = [];

  for (const { file, data } of entries) {
    const { eligible: ok, reasons } = checkBundleEligibility(data, sourcesById, receipts);
    if (ok) eligible.push({ file, data });
    else excluded.push({ file, data, reasons });
  }

  return { eligible, excluded, sourcesById, receipts, total: entries.length, listed };
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * `needs_review` questions whose evidence pins a source version that is no
 * longer the record's current one: some `evidence[].source_sha256` differs
 * from the cited record's `sha256`, while the record itself is usable (not
 * `drifted`, which the drift path already reports, and not `deprecated`,
 * which nothing can be repaired against).
 *
 * These are items an earlier run re-captured the source for but could
 * neither repin (the excerpt is not verbatim in the new text) nor rewrite
 * (the run was scoped to another course). Nothing else presents them again:
 * the mechanical repair otherwise looks only at sources captured in the
 * current run, and the author prompt only at sources that are drifted now.
 *
 * Fail-closed: "could not observe" is never "none stale". An unparseable
 * question or source file, a needs_review question naming no id or no
 * evidence list, a cited source with no record, or a record without a
 * well-formed sha256 throws, because any of them could hide exactly the item
 * this exists to find. A missing directory is the documented absence (no
 * questions, or no sources, at all).
 *
 * @param {string} contentDir
 * @returns {{ source_id: string, question_ids: string[] }[]} sorted by source
 *   id, question ids sorted; an item stale on two sources appears under both
 */
export function stalePinnedQuestions(contentDir) {
  const errors = [];
  const onError = (file, msg) => errors.push(`${file}: ${msg}`);
  const questions = loadYamlDir(contentDir, "questions", onError);
  const sources = loadSources(contentDir, onError);
  const fail = (msg) => {
    throw new Error(`stale pins not observable: ${msg}`);
  };
  if (errors.length) fail(errors.join("; "));
  const bySource = new Map();
  for (const { file, data: q } of questions) {
    if (q?.status !== "needs_review") continue;
    if (typeof q.id !== "string") fail(`${file} names no id`);
    if (!Array.isArray(q.evidence)) fail(`${file} has no evidence list`);
    for (const ev of q.evidence) {
      const src = sources.get(ev?.source_id);
      if (!src) fail(`${q.id} cites ${ev?.source_id}, which has no source record`);
      if (!SHA256_HEX.test(src.sha256 ?? "")) fail(`source ${src.id} has no well-formed sha256`);
      if (UNUSABLE_SOURCE_STATUSES.has(src.status)) continue;
      if (ev.source_sha256 === src.sha256) continue;
      if (!bySource.has(src.id)) bySource.set(src.id, new Set());
      bySource.get(src.id).add(q.id);
    }
  }
  return [...bySource.keys()]
    .sort()
    .map((id) => ({ source_id: id, question_ids: [...bySource.get(id)].sort() }));
}

/**
 * The block the docs hosts prepend to their Markdown twins to tell AI agents
 * how to search the site: front matter whose only top-level key is `agent`.
 * It is not part of the document, so it is neither hashed nor snapshotted.
 * Deliberately narrow: only at the very start, only when the YAML parser reads
 * the block without an error or warning as a single `agent` mapping, and at
 * most the one blank line that separates it from the page.
 *
 * A block that lost its closing `---` would otherwise end at the page's first
 * thematic break, with headings read as YAML comments and indented lines as
 * part of a value. So the block is a bare `agent:` line followed only by the
 * fields the hosts send, two spaces deep and one line each: no blank or comment
 * line, and no inline mapping that could name another field.
 *
 * Anything else stays in the text and so still shows up as drift. Applied to
 * every allowlisted host: the shape decides, not the URL.
 */
const LEADING_FRONT_MATTER = /^---\r?\n((?:[^\n]*\n)*?)---\r?\n(?:\r?\n)?/;
const AGENT_FIELD = /^ {2}(?:instructions|endpoint|method|documentation):(?:[ \t]|$)/;

export function stripAgentFrontMatter(text) {
  const match = LEADING_FRONT_MATTER.exec(text);
  if (!match || !isAgentOnlyMapping(match[1])) return text;
  return text.slice(match[0].length);
}

function isAgentOnlyMapping(yaml) {
  // The parser reads a lone CR as ordinary text, where YAML 1.2 has a line break.
  if (/\r(?!\n)/.test(yaml)) return false;
  const lines = yaml.split(/\r?\n/).slice(0, -1);
  const [opener = "", ...fields] = lines;
  if (opener !== "agent:" || !fields.every((line) => AGENT_FIELD.test(line))) return false;
  try {
    const document = parseDocument(yaml);
    if (document.errors.length > 0 || document.warnings.length > 0) return false;
    const value = document.toJS();
    const keys = Object.keys(value ?? {});
    const agent = value?.agent;
    return keys.length === 1 && typeof agent === "object" && agent !== null && !Array.isArray(agent);
  } catch {
    return false;
  }
}
