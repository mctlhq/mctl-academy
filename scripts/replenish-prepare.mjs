#!/usr/bin/env node
/**
 * Deterministic glue for the Content replenish workflow. Everything an agent
 * must not be trusted to do -- turn its page selection into manifest rows,
 * decide what is re-validated, stage the authoring copies, enforce the caps,
 * scope the review, demote what the reviewer rejected, write the PR body --
 * lives here so it is testable and so the agents' allowed tools stay
 * read-mostly.
 *
 * Subcommands:
 *   limits --max-new <n> --max-questions <n> --now <iso> [--course <id>]
 *          [--objectives <domain-N/id,...>] --out limits.json
 *       Write the run's caps and objective scope (see resolveScope) for the
 *       agents to read and the gates below to enforce. An unknown course or
 *       objective, or objectives without a course, fails here.
 *   manifest --select select.json --candidates candidates.json --out selected.json
 *            [--limits limits.json]
 *       Validate the author's page selection against the discovery report and
 *       the course maps -- the run's target objectives when --limits is given;
 *       write the valid rows (nothing is appended yet) and print one
 *       tab-separated capture line per row.
 *   manifest-commit --selected selected.json --captured <id,id,...>
 *       Append to content/capture-manifest.yaml only the rows whose capture
 *       succeeded, so a failed capture never leaves an orphan row that would
 *       hide the page from discovery for good.
 *   capture-args --candidates candidates.json
 *       Print capture lines for the drifted sources, from their own records.
 *   stage [--dir <path>] [--all | <src-id> ...]
 *       Write <dir>/<id>.md from the R2 snapshot each record names.
 *   revalidation-ids --sources <id,id,...>
 *       Print the needs_review question ids citing any of those sources (the
 *       list may be empty) or pinned to an old version of a current source,
 *       except those a reviewer already rejected unchanged. An unreadable
 *       question or source record fails.
 *   guard --base <git ref> [--max <n>] [--forbid-published-now --author <id> --limits limits.json]
 *       Fail when more than <n> question files changed against the base
 *       (untracked files included; --max omitted disables the cap) or when
 *       any file that was `published` or
 *       `retired` at the base changed at all. With --forbid-published-now
 *       (the author phase) also fail when a changed file is published or
 *       retired NOW: the agent never publishes anything itself. With --limits
 *       (required on the author phase) it also fails on any changed file
 *       outside the run's targets: another course on a scoped run, a course
 *       with no published question on an unscoped one, a held objective.
 *   boundary --base <git ref>
 *       Fail when anything outside content/questions was changed OR created
 *       since the base. The author agent may touch nothing else; this runs
 *       before any repository code is executed with snapshot credentials.
 *   review-ids --base <git ref>
 *       Print the review_ready question ids that differ from the base.
 *   reconcile-decisions [--base <git ref>] [--ids review-ids.txt]
 *                       --decisions decisions.json --out filtered.json
 *       Fail unless the reviewer decided on exactly the ids under review; write
 *       the decisions scoped to them. With --base the scope is recomputed from
 *       the diff rather than read from a file an agent ran beside; given both,
 *       a disagreement between them is itself an error.
 *   set-aside-unverified --base <git ref> [--out set-aside.json]
 *       Delete each question file created since the base whose evidence fails
 *       verification for a reason of its own (see unverifiedNewItems), so one
 *       bad excerpt costs that item and not the whole batch. Anything else the
 *       verifier reports is left in place for the gate that runs next.
 *   demote <q-id> ...
 *       status -> needs_review and drop `reviewed` (a rejected re-validation).
 *   pr-body --candidates c.json --receipt r.json --captured <id,...> [--selected s.json]
 *           [--dropped d.json] [--before b.json --after a.json] [--max n]
 *       Print the generated section of the pull request body.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, parseDocument, isSeq } from "yaml";
import {
  courseObjectives,
  defaultReviewDir,
  loadCourses,
  loadSources,
  loadYamlDir,
  resolveScope,
  stalePinnedQuestions,
} from "./lib/content-model.mjs";
import { questionFingerprint } from "./lib/question-review.mjs";
import { storeFromEnv } from "./lib/snapshot-store.mjs";
import { verifyEvidence } from "./verify-evidence.mjs";
import { isMainModule } from "./lib/entry-point.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CONTENT = process.env.ACADEMY_CONTENT_DIR
  ? resolve(process.env.ACADEMY_CONTENT_DIR)
  : join(ROOT, "content");

const SOURCE_ID = /^src-[a-z0-9][a-z0-9-]{2,62}$/;
const OBJECTIVE = /^domain-[1-9][0-9]*\/[a-z0-9][a-z0-9-]{1,62}$/;
const QUESTION_ID = /^q-[a-z0-9]{12}$/;

export function knownObjectives(contentDir = CONTENT, courseId = null) {
  const courses = loadCourses(contentDir);
  if (courseId) return courseObjectives(courses, courseId);
  const set = new Set();
  for (const course of courses.values()) {
    for (const d of course.domains ?? []) for (const o of d.objectives ?? []) set.add(`${d.id}/${o.id}`);
  }
  return set;
}

/**
 * The run's objective scope as _run/limits.json carries it, re-validated
 * against the course maps and coverage holds in the tree being checked.
 *
 * The file is not optional here: whoever passes it is asking for the scope to
 * be enforced, so an unreadable or malformed file throws instead of reading as
 * "everything is in scope". Every run carries `targets` (course id -> the
 * objectives it may author for); a scoped run also names its `course`, which
 * must be the only target. Each target list is re-resolved, so an objective
 * outside its course map or held in content/coverage/ throws here too.
 *
 * Which courses an unscoped run targets -- those with a published question --
 * is decided once, when the author job writes the file, and not recomputed
 * here: the quarantine that runs in between can demote a course's only
 * published item, and the scope must not move under the agent. _run/ is
 * covered by the snapshot taken before each agent and verified after it, so
 * the file the gates read is the one the workflow wrote.
 *
 * @param {object} args
 * @param {string} args.limitsFile
 * @param {string} [args.contentDir]
 * @returns {{ course: string | null, targets: Record<string, string[]>, excluded: string[] }}
 */
export function readRunScope({ limitsFile, contentDir = CONTENT }) {
  let limits;
  try {
    limits = JSON.parse(readFileSync(limitsFile, "utf8"));
  } catch (e) {
    throw new Error(`${limitsFile}: unreadable, so the run's scope is unknown: ${e.message}`);
  }
  if (!limits || typeof limits !== "object" || Array.isArray(limits) || !("course" in limits)) {
    throw new Error(`${limitsFile}: no "course" key, so the run's scope is unknown`);
  }
  const { course, objectives, targets, excluded = [] } = limits;
  if (course !== null && (typeof course !== "string" || !course)) {
    throw new Error(`${limitsFile}: course is not a course id`);
  }
  if (!targets || typeof targets !== "object" || Array.isArray(targets)) {
    throw new Error(`${limitsFile}: no "targets" mapping, so the run's scope is unknown`);
  }
  if (!Array.isArray(excluded) || !excluded.every((c) => typeof c === "string")) {
    throw new Error(`${limitsFile}: "excluded" is not a list of course ids`);
  }
  const isList = (v) =>
    Array.isArray(v) && v.length > 0 && v.every((o) => typeof o === "string" && OBJECTIVE.test(o));
  if (course === null) {
    if (objectives !== null && objectives !== undefined) {
      throw new Error(`${limitsFile}: objectives without a course`);
    }
  } else {
    if (!isList(objectives)) {
      throw new Error(`${limitsFile}: a scoped run needs a non-empty list of domain-N/<id> objectives`);
    }
    const keys = Object.keys(targets);
    const same =
      keys.length === 1 &&
      keys[0] === course &&
      isList(targets[course]) &&
      [...targets[course]].sort().join() === [...objectives].sort().join();
    if (!same) throw new Error(`${limitsFile}: targets disagree with the scoped course and objectives`);
  }
  /** @type {Record<string, string[]>} */
  const resolved = {};
  for (const [id, list] of Object.entries(targets)) {
    if (!isList(list)) throw new Error(`${limitsFile}: targets.${id} is not a non-empty objective list`);
    resolved[id] = resolveScope({ contentDir, course: id, objectives: list }).objectives;
  }
  return { course, targets: resolved, excluded };
}

/**
 * Changed question files that fall outside the run's scope: a `course_id` the
 * run does not target -- another course on a scoped run, a course with no
 * published question yet on an unscoped one -- or an `objective` outside that
 * course's targets (held objectives included). A file the change deleted is
 * judged by what it was at the base, so a run cannot clear out-of-scope work
 * either. A file that cannot be read is reported: its course is unknown, and
 * unknown is not "in scope".
 *
 * `published`/`retired` at the base and non-.yaml paths are skipped here
 * because guardChanges already refuses them.
 *
 * @param {object} args
 * @param {string[]} args.changed
 * @param {{ course: string | null, targets: Record<string, string[]>, excluded?: string[] }} args.scope
 * @param {(file: string) => {absent: true} | {error: string} | {data: any}} args.readNow
 * @param {(file: string) => any} args.readAtBase  parsed data, or null when absent
 * @param {(file: string) => string | null} [args.statusAtBase]
 */
export function scopeProblems({ changed, scope, readNow, readAtBase, statusAtBase = null }) {
  const targets = new Map(Object.entries(scope.targets).map(([c, list]) => [c, new Set(list)]));
  const excluded = new Set(scope.excluded ?? []);
  const problems = [];
  const outside = (file, data, verb) => {
    const courseId = data?.course_id ?? null;
    const named = JSON.stringify(courseId);
    if (typeof courseId !== "string" || !targets.has(courseId)) {
      let why;
      if (scope.course) why = `but this run is scoped to ${scope.course}`;
      else if (excluded.has(courseId)) {
        why = "which has no published question yet: only a run that names it in `course` may author for it";
      } else why = "which this run does not author for";
      problems.push(`${file} ${verb} course ${named}, ${why}`);
    } else if (!targets.get(courseId).has(data?.objective)) {
      problems.push(
        `${file} ${verb} objective ${JSON.stringify(data?.objective ?? null)}, outside this run's target objectives`,
      );
    }
  };
  for (const file of changed) {
    if (!file.endsWith(".yaml")) continue;
    if (statusAtBase && ["published", "retired"].includes(statusAtBase(file))) continue;
    const now = readNow(file);
    if ("absent" in now) {
      const was = readAtBase(file);
      if (was) outside(file, was, "was deleted from");
      continue;
    }
    if ("error" in now) {
      problems.push(`${file} cannot be checked against this run's scope: ${now.error}`);
      continue;
    }
    outside(file, now.data, "is in");
  }
  return problems;
}

/** A question file as it is on disk, for scopeProblems. */
export function questionOnDisk({ file, cwd = process.cwd() }) {
  const abs = join(cwd, file);
  if (!existsSync(abs)) return { absent: /** @type {true} */ (true) };
  try {
    return { data: parseYaml(readFileSync(abs, "utf8")) };
  } catch (e) {
    return { error: `not parseable YAML: ${String(e?.message ?? e).split("\n")[0]}` };
  }
}

/** A question file as it was at the base, or null when it was not there. */
export function questionAtRef({ base, file, cwd = process.cwd() }) {
  if (!existsAtRef({ base, file, cwd })) return null;
  return parseYaml(git(["show", `${base}:${file}`], cwd));
}

/**
 * Keep only rows the report offered and the course maps can place. A dropped
 * row is reported, never silently fixed: the agent's job was to choose, and a
 * choice outside the offered set is a signal, not a typo.
 */
export function validateSelection({ select, candidates, objectives, existingIds }) {
  const offered = new Map(candidates.newPages.map((p) => [p.url, p]));
  const rows = [];
  const dropped = [];
  const seen = new Set();
  for (const row of Array.isArray(select) ? select : []) {
    const why = [];
    if (typeof row?.id !== "string" || !SOURCE_ID.test(row.id)) why.push("bad id");
    else if (existingIds.has(row.id) || seen.has(row.id)) why.push("id already taken");
    if (!offered.has(row?.url)) why.push("url not in the discovery report");
    else if (seen.has(row.url)) why.push("url already selected under another id");
    const objs = Array.isArray(row?.objectives) ? row.objectives.filter((o) => typeof o === "string") : [];
    const valid = objs.filter((o) => OBJECTIVE.test(o) && objectives.has(o));
    if (!valid.length) why.push("no objective from the course maps");
    if (why.length) {
      dropped.push({ row, why });
      continue;
    }
    seen.add(row.id);
    seen.add(row.url);
    // The title is scraped from the llms.txt index by discover-docs, never
    // taken from the agent. It reaches content/sources/<id>.yaml and
    // content/capture-manifest.yaml, both committed and pushed BEFORE the
    // review job checks the branch out, so an agent-authored string here would
    // sit on the reviewer's filesystem under exactly the source_id each item
    // cites -- a better position for a steering string than any scratch file.
    // Every field the agent contributes is now regex-bounded: a SOURCE_ID, a
    // url from the offered set, objectives from the course maps.
    const page = offered.get(row.url);
    // source.schema.json caps `title` at 300 and parseLlmsIndex bounds nothing:
    // a long index entry would otherwise write a record the schema rejects,
    // after the page was already fetched, hashed and pushed to R2.
    const title = (page.title || "")
      .replace(/[\t\r\n]/g, " ")
      .trim()
      .slice(0, 300);
    rows.push({
      id: row.id,
      url: row.url,
      // The fallback needs a fallback: source.schema.json also sets
      // minLength 1, and a url ending in "/" leaves pop() empty.
      title: title || row.url.split("/").pop().replace(/\.md$/, "") || row.id,
      objectives: [...new Set(valid)],
    });
  }
  return { rows, dropped };
}

export function appendManifestRows(manifestFile, rows) {
  if (!rows.length) return;
  const doc = parseDocument(readFileSync(manifestFile, "utf8"));
  const seq = doc.get("sources");
  if (!isSeq(seq)) throw new Error("capture-manifest.yaml has no sources list");
  for (const row of rows) seq.add(doc.createNode(row));
  writeFileSync(manifestFile, doc.toString());
}

const captureLine = (r) => [r.id, r.url, r.title, r.objectives.join(",")].join("\t");
const splitIds = (text) =>
  (text ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

const FINGERPRINT = /^[0-9a-f]{64}$/;

/**
 * Every recorded review verdict, per question id, from all *-review.json in
 * reviewDir: the live `questions` entries AND the `superseded` ones, because
 * a decision a later receipt moved aside was still made on those bytes.
 *
 * Returns `{ verdicts, problems }`. `verdicts` maps an id to a Map of
 * content_sha256 -> Set of approved booleans, or to null when one of that id's
 * entries is malformed, so nothing can be concluded about it. A non-empty
 * `problems` means the history was NOT read in full -- an unreadable file, or
 * an entry that names no id, could hold the very verdict that matters -- and
 * the caller must then conclude nothing about any id. A missing directory is
 * the one documented absence: no receipts, so no verdicts.
 *
 * @param {string} reviewDir
 */
export function reviewVerdicts(reviewDir) {
  const verdicts = new Map();
  const problems = [];
  if (!existsSync(reviewDir)) return { verdicts, problems };
  let files;
  try {
    files = readdirSync(reviewDir).filter((n) => n.endsWith("-review.json"));
  } catch (e) {
    return { verdicts, problems: [`${reviewDir}: unreadable: ${e.message}`] };
  }
  for (const f of files.sort()) {
    let receipt;
    try {
      receipt = JSON.parse(readFileSync(join(reviewDir, f), "utf8"));
    } catch (e) {
      problems.push(`${f}: unreadable review receipt: ${e.message}`);
      continue;
    }
    const sections = [receipt?.questions, receipt?.superseded ?? []];
    if (typeof receipt?.reviewer !== "string" || !sections.every(Array.isArray)) {
      problems.push(`${f}: not a review receipt (reviewer, questions[] and optional superseded[])`);
      continue;
    }
    for (const entry of sections.flat()) {
      if (typeof entry?.id !== "string") {
        problems.push(`${f}: an entry names no question id`);
        continue;
      }
      if (verdicts.has(entry.id) && verdicts.get(entry.id) === null) continue;
      if (typeof entry.approved !== "boolean" || !FINGERPRINT.test(entry.content_sha256 ?? "")) {
        verdicts.set(entry.id, null);
        continue;
      }
      const bySha = verdicts.get(entry.id) ?? new Map();
      if (!bySha.has(entry.content_sha256)) bySha.set(entry.content_sha256, new Set());
      bySha.get(entry.content_sha256).add(entry.approved);
      verdicts.set(entry.id, bySha);
    }
  }
  return { verdicts, problems };
}

/**
 * Whether a reviewer already rejected exactly these bytes and none ever
 * approved them, in which case sending the item back changes nothing the
 * reviewer judged and buys the same rejection again (mctl-academy#388). The
 * fingerprint is the receipts' own: item text, options, answer and every
 * cited excerpt and pin, so any edit to what was judged makes this false.
 * Anything short of a clean, readable record of such a rejection is false.
 */
export function rejectedUnchanged(question, verdicts) {
  const bySha = verdicts.get(question.id);
  if (!bySha) return false;
  const seen = bySha.get(questionFingerprint(question));
  return Boolean(seen) && seen.has(false) && !seen.has(true);
}

/**
 * The needs_review question ids citing any of the re-captured sources, plus
 * every stale-pinned one (see stalePinnedQuestions: an item whose evidence
 * pins an old version of a source that is current now, which no capture in
 * this run need touch), minus those a reviewer already rejected unchanged
 * (see rejectedUnchanged). When the receipts cannot be read in full nothing
 * is held back: "could not tell" re-selects, it never skips. When the
 * questions or source records cannot be read in full this throws: "could not
 * tell" is never "nothing stale".
 */
export function revalidationIds({
  contentDir = CONTENT,
  sourceIds,
  reviewDir = defaultReviewDir(contentDir),
  onSkip = null,
  onProblem = null,
}) {
  const wanted = new Set(sourceIds);
  const stale = new Set(stalePinnedQuestions(contentDir).flatMap((s) => s.question_ids));
  const cited = loadYamlDir(contentDir, "questions")
    .map((e) => e.data)
    .filter(
      (q) =>
        q.status === "needs_review" &&
        (stale.has(q.id) || (q.evidence ?? []).some((ev) => wanted.has(ev.source_id))),
    );
  const { verdicts, problems } = reviewVerdicts(reviewDir);
  for (const p of problems) onProblem?.(p);
  return cited
    .filter((q) => {
      if (problems.length || !rejectedUnchanged(q, verdicts)) return true;
      onSkip?.(q.id);
      return false;
    })
    .map((q) => q.id)
    .sort();
}

const git = (args, cwd) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

/**
 * Every git command whose output is a LIST OF PATHS must be read this way.
 * With core.quotePath on (the default) git renders a path holding a quote, a
 * tab, a newline or a non-ASCII byte as a C-escaped, double-quoted string, and
 * a newline inside a path splits one entry into two. Either shape makes a real
 * file unrecognisable to the caller: `statusOnDisk` cannot stat it and returns
 * null, and `guardChanges` then skips the file entirely. `-z` emits the raw
 * bytes, NUL-separated, so nothing about the name can hide it.
 *
 * @param {string[]} args
 * @param {string} [cwd]
 * @returns {string[]}
 */
const gitPaths = (args, cwd) => {
  // Before the `--`: everything after it is a pathspec, and a trailing -z
  // would be read as the name of a file to look at.
  const cut = args.indexOf("--");
  const withZ = cut === -1 ? [...args, "-z"] : [...args.slice(0, cut), "-z", ...args.slice(cut)];
  return git(withZ, cwd).split("\0").filter(Boolean);
};

/**
 * Question files that differ from the base: tracked changes AND untracked
 * files. `git diff` alone never lists a file the author agent just created,
 * which is its dominant output.
 *
 * Not --exclude-standard, for the same reason as below: the agent can write
 * content/questions/.gitignore, and every file named there would then fall out
 * of the cap and out of guardChanges while still sitting in the tree the gates
 * run over. Without the flag the .gitignore is itself reported, and
 * guardChanges refuses it for not being a .yaml file.
 */
export function changedQuestionFiles({ base, cwd = process.cwd() }) {
  // --no-renames: a rename pairs the two paths and --name-only then prints
  // only the new one, so the old path -- possibly off-scope or published at
  // the base -- would never be judged. Each side must be listed on its own.
  const tracked = gitPaths(["diff", "--no-renames", "--name-only", base, "--", "content/questions"], cwd);
  const untracked = gitPaths(["ls-files", "--others", "--", "content/questions"], cwd);
  return [...new Set([...tracked, ...untracked])].sort();
}

/**
 * Everything outside content/questions that moved since the base, whether it
 * was edited or newly created. `git diff` never lists an untracked path, so a
 * file the agent CREATES -- a source record, a schema, a workflow -- is
 * invisible to it, and that is precisely what this boundary exists to catch.
 *
 * Deliberately NOT --exclude-standard: honouring .gitignore would turn that
 * file into the exception list, so an ignored .env, *.log, dist/ or a
 * generated client artefact is reported here like anything else.
 *
 * What this does NOT cover is node_modules: `bun install` leaves tens of
 * thousands of untracked files there before the base commit, so the check
 * cannot look at it without a different technique (hashing the tree around
 * the agent, or a node_modules-free worktree). The agents write under an
 * unscoped grant (a scoped one is silently denied by the action), so that path
 * is closed by discarding and reinstalling node_modules after every agent --
 * see "Guard the executable surface" in content-replenish.yml -- and not by
 * this function.
 */
export function boundaryProblems({ base, cwd = process.cwd(), strict = false, allow = [] }) {
  // _run/ is the workflow's own scratch space and _agent/ is where the agents
  // are told to put their output, so neither can be reported here. Nothing in
  // _agent/ is trusted: each file is read by exactly one step, which validates
  // it, and the workflow deletes everything else there before any repository
  // code runs. The agents' grant is the unscoped Write tool, so this check --
  // not the grant -- is what keeps them out of the rest of the tree.
  //
  // Long-form magic: `:!_run/**` is parsed as the unknown short magic `_`.
  // node_modules is excluded at both levels; `**/` alone does not cover the
  // repository root.
  //
  // `strict` drops the content/questions exemption: only the AUTHOR agent is
  // allowed to write questions, so the check placed after the selector and
  // after the reviewer -- neither of which may touch content/ at all -- is the
  // strict one. `allow` carries the few paths a deterministic step of the
  // workflow legitimately placed before the check runs.
  const area = strict ? "the repository" : "content/questions";
  const spec = [
    "--",
    ".",
    ...(strict ? [] : [":(exclude)content/questions/**"]),
    ":(exclude)_run/**",
    ":(exclude)_agent/**",
    ":(exclude)node_modules/**",
    ":(exclude)**/node_modules/**",
    ...allow.map((p) => `:(exclude)${p}`),
  ];
  const problems = [];
  // --no-renames for the same reason as changedQuestionFiles: a file moved
  // into an exempt area would otherwise be listed only by its exempt new path.
  for (const f of gitPaths(["diff", "--no-renames", "--name-only", base, ...spec], cwd)) {
    problems.push(`${f} was changed outside ${area}`);
  }
  for (const f of gitPaths(["ls-files", "--others", ...spec], cwd)) {
    problems.push(`${f} was created outside ${area}`);
  }
  return problems;
}

/**
 * Whether a path existed at the base. An unresolvable base throws instead of
 * answering "no": that answer would make every file look newly created, and
 * set-aside-unverified deletes what it believes is new.
 */
export function existsAtRef({ base, file, cwd = process.cwd() }) {
  try {
    git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`], cwd);
  } catch {
    throw new Error(`base ${base} does not resolve to a commit`);
  }
  try {
    git(["cat-file", "-e", `${base}:${file}`], cwd);
    return true;
  } catch {
    return false;
  }
}

/**
 * Which evidence failures may be settled by setting the item aside.
 *
 * Only a file this run CREATED, and only when every failure on it is a
 * "citation" failure -- the item's own fault. A file that existed at the base
 * is someone's earlier work (a re-validated needs_review item, a rewrite), and
 * deleting it would lose that work rather than decline new work; a "store"
 * failure says the snapshot could not be read, which proves nothing about the
 * item and must keep failing the run. A failure with no file (an unconfigured
 * store) is never settled here either.
 *
 * @param {object} args
 * @param {{file?: string, kind: string, message: string}[]} args.failures
 * @param {(file: string) => boolean} args.created
 * @returns {{file: string, reasons: string[]}[]} sorted by file
 */
export function unverifiedNewItems({ failures, created }) {
  const byFile = new Map();
  for (const f of failures) {
    if (!f.file) continue;
    if (!byFile.has(f.file)) byFile.set(f.file, []);
    byFile.get(f.file).push(f);
  }
  return [...byFile.entries()]
    .filter(
      ([file, fs]) =>
        file.startsWith("content/questions/") && fs.every((f) => f.kind === "citation") && created(file),
    )
    .map(([file, fs]) => ({ file, reasons: fs.map((f) => f.message) }))
    .sort((a, b) => a.file.localeCompare(b.file));
}

export function statusAtRef({ base, file, cwd = process.cwd() }) {
  try {
    return parseYaml(git(["show", `${base}:${file}`], cwd))?.status ?? null;
  } catch {
    return null;
  }
}

/**
 * Every question the agent added or rewrote must carry the run's own author id.
 * AUTHOR_ID already drives the commit message, the PR body and the agent's
 * prompt, but a prompt is an instruction, not a guarantee: the first Nebius run
 * produced files GLM wrote and `agent:claude-author` signed, because the id had
 * been spelled literally in the prompt. Under CONTENT-POLICY authorship and
 * approval are separated mechanically, so this is checked mechanically too.
 *
 * @param {object} args
 * @param {string[]} args.changed  question files changed against the base
 * @param {string} args.expected  the run's author id, e.g. "agent:glm-author"
 * @param {(file: string) => string | null} args.authoredBy  as written on disk;
 *   "" when the file parses but carries no id, null when there is nothing to read
 * @param {(file: string) => string | null} [args.statusAtBase]  only `published`
 *   and `retired` are exempt: they are other agents' work, and guardChanges
 *   rejects a change to them anyway, so naming them here would report one fault
 *   twice. Everything else the agent touched -- a new file, a needs_review
 *   rewrite, a review_ready item left on the branch by an earlier run -- is this
 *   run's work and carries this run's id.
 */
export function authorshipProblems({ changed, expected, authoredBy, statusAtBase = null }) {
  const problems = [];
  for (const file of changed) {
    if (statusAtBase && ["published", "retired"].includes(statusAtBase(file))) continue;
    const by = authoredBy(file);
    // null is "no file, or one that does not parse" -- both already reported.
    if (by === null) continue;
    if (by === "") {
      // The schema requires `authored` and lint:content runs in the same gate,
      // but a rule that holds only because of what another gate happens to do
      // first is one reordering away from not holding at all.
      problems.push(`${file} carries no authored id, and this run's author is ${expected}`);
      continue;
    }
    if (by !== expected) {
      problems.push(`${file} is authored by ${by}, but this run's author is ${expected}`);
    }
  }
  return problems;
}

/**
 * @param {object} args
 * @param {string[]} args.changed  question files changed against the base
 * @param {(file: string) => string | null} args.statusAtBase  null when absent at base
 * @param {number | null} args.max  null disables the cap (the post-promotion call)
 * @param {(file: string) => string | null} [args.statusNow]  current status; when given, a
 *   changed file that is now `published` or `retired` is rejected too. That is the
 *   author-phase rule: the agent may only ever leave a file review_ready or needs_review,
 *   never publish one itself (a backdated human `reviewed` block would otherwise pass
 *   the lint). The post-promotion guard omits it.
 * @param {(file: string) => string | null} [args.problemNow]  why the parser refused a
 *   file, for the unparseable case. Injected for the same reason as statusNow: this
 *   function never reads the disk itself.
 */
export function guardChanges({ changed, statusAtBase, max, statusNow = null, problemNow = null }) {
  const problems = [];
  if (max !== null) {
    if (!Number.isInteger(max) || max < 0) problems.push(`cap must be a non-negative integer, got ${max}`);
    else if (changed.length > max) problems.push(`${changed.length} question files changed, cap is ${max}`);
  }
  for (const file of changed) {
    // The author agent writes under an unscoped grant, and this check is the
    // only thing standing between it and `git add content/questions/`.
    // A planted .mjs is not caught by the status rules below: parseYaml reads
    // `process.exit(0)` as an ordinary string, so statusOnDisk returns null
    // rather than "unparseable" and the file is committed. Nothing in this
    // repository globs that directory for code today; the point is that
    // nothing later has to keep not doing so.
    if (!file.endsWith(".yaml")) {
      problems.push(`${file} is not a .yaml file and has no business in content/questions`);
      continue;
    }
    // Every consumer (lint:content, verify-evidence, the bundle builder) reads
    // one directory level with a single readdirSync, so a nested .yaml would be
    // committed by `git add content/questions/` yet never linted or bundled.
    if (file.slice("content/questions/".length).includes("/")) {
      problems.push(`${file} is nested below content/questions; only top-level question files are read`);
      continue;
    }
    const status = statusAtBase(file);
    if (status === "published") problems.push(`${file} was published at the base and must not change here`);
    if (status === "retired") problems.push(`${file} is retired and must not change here`);
    if (statusNow) {
      const now = statusNow(file);
      if (now === "published" || now === "retired") {
        problems.push(
          `${file} is ${now} after authoring; only review_ready or needs_review may leave this step`,
        );
      }
      if (now === "unparseable") {
        // guardChanges stays pure: the caller that reads from disk is also the
        // one that can say WHY the parser refused the file.
        const why = problemNow?.(file);
        problems.push(`${file} is not parseable YAML after authoring${why ? `: ${why}` : ""}`);
      }
    }
  }
  return problems;
}

/**
 * The parser's own complaint about a file, for the boundary error. statusOnDisk
 * swallows it to answer a yes/no question; naming the file without saying what
 * is wrong with it leaves whoever reads the failed run with nothing to act on,
 * and the authored file never reaches a branch they could open.
 */
export function yamlProblem({ file, cwd = process.cwd() }) {
  try {
    parseYaml(readFileSync(join(cwd, file), "utf8"));
    return "the file parses on re-read; it changed under the gate";
  } catch (e) {
    return String(e?.message ?? e).split("\n")[0];
  }
}

export function authoredOnDisk({ file, cwd = process.cwd() }) {
  const abs = join(cwd, file);
  if (!existsSync(abs)) return null;
  try {
    return parseYaml(readFileSync(abs, "utf8"))?.authored?.by ?? "";
  } catch {
    // "unparseable", which the guard reports on its own; returning "" here
    // instead would report the same file twice under two different faults.
    return null;
  }
}

export function statusOnDisk({ file, cwd = process.cwd() }) {
  const abs = join(cwd, file);
  if (!existsSync(abs)) return null;
  try {
    return parseYaml(readFileSync(abs, "utf8"))?.status ?? null;
  } catch {
    return "unparseable";
  }
}

/** review_ready ids among the files that differ from the base, read as YAML. */
export function reviewIds({ base, cwd = process.cwd() }) {
  const ids = [];
  for (const file of changedQuestionFiles({ base, cwd })) {
    const abs = join(cwd, file);
    if (!existsSync(abs)) continue;
    const data = parseYaml(readFileSync(abs, "utf8"));
    if (data?.status === "review_ready" && typeof data.id === "string") ids.push(data.id);
  }
  return ids.sort();
}

/**
 * The reading list the reviewer was handed against the set recomputed from the
 * diff at the point of use. Any disagreement is reported: an id only in the
 * file would be promoted outside this run's diff, and an id only in the diff
 * would ship without the reviewer ever having seen it.
 *
 * @param {string[]} derived
 * @param {string[]} handed
 * @returns {string[]}
 */
export function reviewScopeProblems(derived, handed) {
  return [
    ...derived.filter((id) => !handed.includes(id)).map((id) => `${id} is reviewable but was not listed`),
    ...handed.filter((id) => !derived.includes(id)).map((id) => `${id} was listed but is not reviewable`),
  ];
}

/**
 * The reviewer decides on exactly the items this run put in front of it:
 * an id it added would be promoted outside the run's cap and diff, an id it
 * skipped would ship unreviewed and unmentioned.
 */
export function reconcileDecisions({ ids, decisions }) {
  const wanted = new Set(ids);
  const list = Array.isArray(decisions) ? decisions : [];
  const decided = new Set(list.map((d) => d?.id).filter((id) => typeof id === "string"));
  const extra = [...decided].filter((id) => !wanted.has(id)).sort();
  const missing = [...wanted].filter((id) => !decided.has(id)).sort();
  const problems = [];
  if (extra.length) problems.push(`decisions for ids not under review: ${extra.join(", ")}`);
  if (missing.length) problems.push(`no decision for: ${missing.join(", ")}`);
  return { problems, decisions: list.filter((d) => wanted.has(d?.id)) };
}

export function demote(contentDir, ids) {
  for (const id of ids) {
    if (!QUESTION_ID.test(id)) throw new Error(`refusing to demote ${JSON.stringify(id)}: not a question id`);
    const file = join(contentDir, "questions", `${id}.yaml`);
    const doc = parseDocument(readFileSync(file, "utf8"));
    doc.set("status", "needs_review");
    doc.delete("reviewed");
    writeFileSync(file, doc.toString());
  }
}

export function prBody({
  candidates,
  receipt,
  captured = [],
  selected = [],
  before = null,
  after = null,
  dropped = [],
  max = null,
}) {
  const approved = receipt.questions.filter((q) => q.approved);
  const rejected = receipt.questions.filter((q) => !q.approved);
  const capturedSet = new Set(captured);
  const capturedUrls = new Set(selected.filter((r) => capturedSet.has(r.id)).map((r) => r.url));
  const lines = ["## Replenish run", ""];
  if (candidates.course) {
    lines.push(
      `Scoped to course \`${candidates.course}\`: gaps and new pages cover that course only; drift is reported for all courses.`,
      "",
    );
  }
  // `stalePinned` is absent from a report older than the key; that reads as
  // "?" rather than as zero stale items.
  const stale = Array.isArray(candidates.stalePinned)
    ? new Set(candidates.stalePinned.flatMap((s) => s.question_ids ?? [])).size
    : "?";
  lines.push(
    `Discovery: ${candidates.newPagesTotal} uncited pages in the indices, ${candidates.newPages.length} offered, ${candidates.drifted.length} drifted sources, ${stale} stale-pinned quarantined items, ${(candidates.unreachable ?? []).length} unreachable, ${candidates.gaps.length} gaps.`,
    "",
  );
  lines.push("### Sources captured in this PR", "");
  let any = false;
  for (const id of captured) {
    const d = candidates.drifted.find((x) => x.id === id);
    const row = selected.find((r) => r.id === id);
    if (d) lines.push(`- re-captured \`${id}\` [${d.classification}] ${d.summary || d.url}`);
    else lines.push(`- new \`${id}\`${row ? ` — ${row.title}: ${row.url}` : ""}`);
    any = true;
  }
  if (!any) lines.push("- none");
  const offeredNotCaptured = candidates.newPages.filter((p) => !capturedUrls.has(p.url));
  if (offeredNotCaptured.length) {
    lines.push("", "### Offered by discovery, not captured this run", "");
    for (const p of offeredNotCaptured) lines.push(`- ${p.title} — ${p.url}`);
  }
  if (dropped.length) {
    // Its own heading: without one these lines were appended to whichever
    // section ran last, so a dropped selection could read as an entry under
    // "Sources captured in this PR" -- the list a human reads to tick the
    // attestation. The row is the selector agent's unvalidated object, and a
    // PR body read by a human is the right destination for it, but it is
    // capped so a pathological row cannot bury the sections below.
    lines.push("", "### Selections dropped by validation", "");
    for (const d of dropped) {
      const row = JSON.stringify(d.row?.id ?? d.row) ?? "";
      lines.push(`- ${row.length > 200 ? `${row.slice(0, 200)}...` : row}: ${d.why.join("; ")}`);
    }
  }
  if (candidates.unreachable?.length) {
    lines.push("", "### Unreachable sources (not changed here; needs a human decision)", "");
    for (const u of candidates.unreachable) {
      lines.push(
        `- \`${u.id}\`${u.status === 404 ? " page gone (HTTP 404)" : u.status === "moved" ? " page moved" : ""}: ${u.message}`,
      );
    }
  }
  lines.push("", `### Review by \`${receipt.reviewer}\` (${receipt.reviewed_at})`, "");
  lines.push(
    `${approved.length} approved and promoted, ${rejected.length} rejected.${max !== null ? ` Cap for this run: ${max} question files.` : ""}`,
  );
  for (const q of rejected) lines.push(`- rejected \`${q.id}\`: ${q.reason}`);
  // Stale-pinned items the run offered but nobody touched: the author leaves
  // one untouched when the re-captured page no longer documents its concept.
  // Computed from candidates and the receipt, never from the author's own
  // notes (agent-written text does not reach this body). Without this list
  // the skip was visible only in an artifact nobody downloads, and the same
  // items were offered again on every run (14.11: 12 of them across 4 runs).
  if (Array.isArray(candidates.stalePinned)) {
    const reviewed = new Set(receipt.questions.map((q) => q.id));
    // Grouped by question: an item citing two stale-pinned sources appears
    // in both entries, and the list must match the Discovery line's count.
    const bySource = new Map();
    for (const s of candidates.stalePinned) {
      for (const id of s.question_ids ?? []) {
        if (reviewed.has(id)) continue;
        bySource.set(id, [...(bySource.get(id) ?? []), s.source_id]);
      }
    }
    const untouched = [...bySource].map(([id, sources]) => ({ id, sources }));
    if (untouched.length) {
      lines.push(
        "",
        "### Quarantined items left untouched",
        "",
        "Offered as stale-pinned, not revised this run: usually the re-captured page no longer documents the concept, or the item is outside this run's course scope. The author's reasons are in this run's `authoring` artifact (`_agent/CHANGES.md`). They are offered again on every run until a human retires or re-sources them.",
        "",
      );
      for (const u of untouched) {
        const label = u.sources.length > 1 ? "sources" : "source";
        lines.push(`- \`${u.id}\` (${label} ${u.sources.map((x) => `\`${x}\``).join(", ")})`);
      }
    }
  }
  if (before && after) {
    lines.push("", "### Mock shortfall before → after", "");
    for (const c of after) {
      const prev = before.find((b) => b.course === c.course);
      const cells = c.domains.map(
        (d) => `${d.id} ${prev?.domains.find((x) => x.id === d.id)?.mockShortfall ?? "?"}→${d.mockShortfall}`,
      );
      lines.push(`- ${c.course}: ${cells.join(", ")} (published ${prev?.published ?? "?"}→${c.published})`);
    }
    // Advisory only (scripts/content-quality-report.mjs); absent keys come
    // from a report older than the diagnostics and read as "?".
    if (after.some((c) => c.metrics)) {
      const pc = (x) => (typeof x === "number" ? `${Math.round(x * 100)}%` : "?");
      const num = (x) => (typeof x === "number" ? String(x) : "?");
      const dups = (c) =>
        c?.nearDuplicates ? c.nearDuplicates.filter((p) => !p.allowlisted).length : undefined;
      const row = (label, b, a, f) => `${label} ${f(b)}→${f(a)}`;
      lines.push("", "### Quality diagnostics before → after (advisory)", "");
      for (const c of after) {
        const prev = before.find((b) => b.course === c.course);
        const m = c.metrics ?? {};
        const p = prev?.metrics ?? {};
        lines.push(
          `- ${c.course}: ${[
            row("correct longest", p.correctLongestShare, m.correctLongestShare, pc),
            row("mean length ratio", p.meanLengthRatio, m.meanLengthRatio, num),
            row("short distractor", p.shortDistractorShare, m.shortDistractorShare, pc),
            row(
              "absolutes only in distractors",
              p.absoluteOnlyInDistractorsShare,
              m.absoluteOnlyInDistractorsShare,
              pc,
            ),
            row("distractors citing the docs", p.citesDocsInOptionShare, m.citesDocsInOptionShare, pc),
            row("volatile", p.volatileShare, m.volatileShare, pc),
            row("scenario stems", p.scenarioShare, m.scenarioShare, pc),
            row("near-duplicate pairs", dups(prev), dups(c), num),
          ].join(", ")}`,
        );
      }
      const promoted = new Set(approved.map((q) => q.id));
      const seen = new Set();
      const flagged = [];
      for (const c of after) {
        for (const p of c.nearDuplicates ?? []) {
          const key = p.ids.join(",");
          if (p.allowlisted || seen.has(key) || !p.ids.some((id) => promoted.has(id))) continue;
          seen.add(key);
          flagged.push(p);
        }
      }
      if (flagged.length) {
        lines.push("", "Near-duplicate pairs involving promoted items:", "");
        for (const p of flagged) {
          lines.push(
            `- \`${p.ids[0]}\` / \`${p.ids[1]}\` (${p.relation}, cosine ${p.cosine}, key-term overlap ${p.keyOverlap})`,
          );
        }
      }
    }
  }
  lines.push(
    "",
    "Receipt and fingerprints are committed under `docs/content/`. Evidence CI verifies every excerpt against the R2 snapshot. Attestation is signed by the human merging this PR, not by the workflow.",
  );
  return lines.join("\n");
}

function opt(args, name) {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return undefined;
  if (i + 1 >= args.length || args[i + 1].startsWith("--")) throw new Error(`--${name} needs a value`);
  return args[i + 1];
}
const readJson = (f) => JSON.parse(readFileSync(f, "utf8"));

async function main(argv) {
  const [cmd, ...args] = argv;
  if (cmd === "manifest") {
    const select = readJson(opt(args, "select"));
    const candidates = readJson(opt(args, "candidates"));
    const out = opt(args, "out") ?? "selected.json";
    const existingIds = new Set(loadSources(CONTENT).keys());
    const manifestFile = join(CONTENT, "capture-manifest.yaml");
    for (const row of parseYaml(readFileSync(manifestFile, "utf8"))?.sources ?? []) existingIds.add(row.id);
    // A run scoped to one course places pages only on that course's
    // objectives, and with --limits only on the run's target objectives. The
    // two files come from different jobs; a disagreement on the course is an
    // error, never a choice between them.
    const limitsFile = opt(args, "limits");
    let objectives;
    if (limitsFile) {
      const scope = readRunScope({ limitsFile });
      if ((scope.course ?? null) !== (candidates.course ?? null)) {
        throw new Error(
          `limits.json is scoped to ${scope.course ?? "no course"} but the discovery report to ${candidates.course ?? "no course"}`,
        );
      }
      // Source objectives carry no course of their own; every course's ids
      // are prefixed per course, so the union of the targets is unambiguous.
      objectives = new Set(Object.values(scope.targets).flat());
    } else {
      objectives = knownObjectives(CONTENT, candidates.course ?? null);
    }
    const { rows, dropped } = validateSelection({ select, candidates, objectives, existingIds });
    for (const d of dropped)
      console.error(`::warning::dropped selection ${JSON.stringify(d.row)}: ${d.why.join("; ")}`);
    writeFileSync(out, JSON.stringify(rows, null, 2));
    writeFileSync(opt(args, "dropped") ?? "dropped.json", JSON.stringify(dropped, null, 2));
    for (const r of rows) console.log(captureLine(r));
    return;
  }
  if (cmd === "limits") {
    const int = (name) => {
      const v = opt(args, name);
      if (!/^[0-9]+$/.test(v ?? "")) throw new Error(`--${name} must be a non-negative integer`);
      return Number(v);
    };
    const now = opt(args, "now");
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(now ?? ""))
      throw new Error("--now must be ISO 8601 UTC");
    const scope = resolveScope({
      contentDir: CONTENT,
      course: opt(args, "course") || null,
      objectives: opt(args, "objectives") ?? null,
    });
    const limits = {
      max_new: int("max-new"),
      max_questions: int("max-questions"),
      now,
      course: scope.course,
      objectives: scope.objectives,
      targets: scope.targets,
      held: scope.held,
      excluded: scope.excluded,
    };
    writeFileSync(opt(args, "out") ?? "limits.json", JSON.stringify(limits, null, 2) + "\n");
    const count = Object.values(scope.targets).flat().length;
    const held = Object.values(scope.held).flat().length;
    console.log(
      `${scope.course ? `scoped to ${scope.course}` : "unscoped"}: ${count} target objective(s) in ${Object.keys(scope.targets).length} course(s), ${held} held${scope.excluded.length ? `; excluded until named: ${scope.excluded.join(", ")}` : ""}`,
    );
    return;
  }
  if (cmd === "manifest-commit") {
    const rows = readJson(opt(args, "selected"));
    const captured = new Set(splitIds(opt(args, "captured")));
    appendManifestRows(
      join(CONTENT, "capture-manifest.yaml"),
      rows.filter((r) => captured.has(r.id)),
    );
    return;
  }
  if (cmd === "capture-args") {
    const candidates = readJson(opt(args, "candidates"));
    const sources = loadSources(CONTENT);
    for (const d of candidates.drifted) {
      const rec = sources.get(d.id);
      if (!rec || !(rec.objectives ?? []).length) continue;
      console.log(captureLine({ id: rec.id, url: rec.url, title: rec.title, objectives: rec.objectives }));
    }
    return;
  }
  if (cmd === "stage") {
    const store = storeFromEnv();
    if (!store) throw new Error("snapshot store is not configured");
    const sources = loadSources(CONTENT);
    const dir = opt(args, "dir") ?? "captured";
    const flags = new Set(["--all", "--dir", dir]);
    const ids = args.includes("--all") ? [...sources.keys()] : args.filter((a) => !flags.has(a));
    mkdirSync(dir, { recursive: true });
    for (const id of ids) {
      const rec = sources.get(id);
      if (!rec) throw new Error(`${id}: no such source record`);
      if (rec.status === "deprecated") continue;
      if (!rec.snapshot?.key) {
        console.warn(`::warning::${id}: no snapshot recorded yet; not staged`);
        continue;
      }
      const text = await store.get(rec.snapshot.key);
      if (text === null) throw new Error(`${id}: snapshot ${rec.sha256} absent from the store`);
      writeFileSync(join(dir, `${id}.md`), text, "utf8");
      console.log(`staged ${join(dir, `${id}.md`)}`);
    }
    return;
  }
  if (cmd === "revalidation-ids") {
    const ids = revalidationIds({
      sourceIds: splitIds(opt(args, "sources")),
      // stderr: the workflow captures stdout as the id list.
      onSkip: (id) => console.error(`::notice::${id}: already rejected unchanged; not sent back to review`),
      onProblem: (p) => console.error(`::warning::review receipts not fully readable, nothing skipped: ${p}`),
    });
    console.log(ids.join(" "));
    return;
  }
  if (cmd === "guard") {
    const base = opt(args, "base");
    // Without --max there is no cap: the post-promotion call re-checks the
    // base-status rule over a set that legitimately includes the items the
    // mechanical re-validation repaired, which were never the agent's to cap.
    const maxArg = opt(args, "max");
    const max = maxArg === undefined ? null : Number(maxArg);
    const changed = changedQuestionFiles({ base });
    const problems = guardChanges({
      changed,
      statusAtBase: (file) => statusAtRef({ base, file }),
      max,
      statusNow: args.includes("--forbid-published-now") ? (file) => statusOnDisk({ file }) : null,
      problemNow: (file) => yamlProblem({ file }),
    });
    // The author phase must name the run's author: an omitted --author used to
    // be indistinguishable from a pass, which makes the only mechanical link
    // between AUTHOR_ID and content/questions a flag someone can drop.
    const expected = opt(args, "author");
    const authorPhase = args.includes("--forbid-published-now");
    if (authorPhase && !expected) {
      console.error("::error::guard --author <id> is required on the author phase");
      process.exit(1);
    }
    // The same reasoning for the scope: a scoped run whose gate quietly lost
    // --limits would check nothing, so the author phase must name the file.
    const limitsFile = opt(args, "limits");
    if (authorPhase && !limitsFile) {
      console.error("::error::guard --limits <file> is required on the author phase");
      process.exit(1);
    }
    if (limitsFile) {
      const scope = readRunScope({ limitsFile });
      problems.push(
        ...scopeProblems({
          changed,
          scope,
          readNow: (file) => questionOnDisk({ file }),
          readAtBase: (file) => questionAtRef({ base, file }),
          statusAtBase: (file) => statusAtRef({ base, file }),
        }),
      );
    }
    if (expected) {
      problems.push(
        ...authorshipProblems({
          changed,
          expected,
          authoredBy: (file) => authoredOnDisk({ file }),
          statusAtBase: (file) => statusAtRef({ base, file }),
        }),
      );
    }
    for (const p of problems) console.error(`::error::${p}`);
    console.log(`${changed.length} question file(s) changed against ${base}`);
    if (problems.length) process.exit(1);
    return;
  }
  if (cmd === "boundary") {
    const strict = args.includes("--strict");
    const allow = args.flatMap((a, i) => (a === "--allow" ? [args[i + 1]] : [])).filter(Boolean);
    const problems = boundaryProblems({ base: opt(args, "base"), strict, allow });
    for (const p of problems) console.error(`::error::${p}`);
    console.log(
      `${problems.length} path(s) outside ${strict ? "the repository" : "content/questions"} moved since the base`,
    );
    if (problems.length) process.exit(1);
    return;
  }
  if (cmd === "review-ids") {
    console.log(reviewIds({ base: opt(args, "base") }).join("\n"));
    return;
  }
  if (cmd === "reconcile-decisions") {
    // --base recomputes the scope here, at the point of use. Neither _run/**
    // nor _agent/** is visible to any boundary check, by construction, so the
    // reading list handed to the reviewer is a file that sits beside the
    // reviewer unseen -- and it is what decides which ids may be promoted.
    // Deriving the ids from the diff makes that file purely the reviewer's
    // copy, and comparing the two reports the tampering instead of obeying it.
    const base = opt(args, "base");
    const handedFile = opt(args, "ids");
    const handed = handedFile
      ? readFileSync(handedFile, "utf8")
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean)
      : null;
    const ids = base ? reviewIds({ base }) : handed;
    if (base && handed) {
      const drift = reviewScopeProblems(ids, handed);
      for (const d of drift) console.error(`::error::the review set moved while the reviewer ran: ${d}`);
      if (drift.length) process.exit(1);
    }
    const { problems, decisions } = reconcileDecisions({ ids, decisions: readJson(opt(args, "decisions")) });
    for (const p of problems) console.error(`::error::${p}`);
    if (problems.length) process.exit(1);
    writeFileSync(opt(args, "out"), JSON.stringify(decisions, null, 2));
    console.log(`${decisions.length} decision(s) scoped to the items under review`);
    return;
  }
  if (cmd === "set-aside-unverified") {
    const base = opt(args, "base");
    if (!base) throw new Error("set-aside-unverified needs --base");
    const store = storeFromEnv();
    if (!store) throw new Error("snapshot store is not configured");
    const { failures } = await verifyEvidence({ contentDir: CONTENT, store });
    const setAside = unverifiedNewItems({ failures, created: (file) => !existsAtRef({ base, file }) });
    for (const { file, reasons } of setAside) {
      rmSync(join(CONTENT, file.slice("content/".length)));
      console.error(`::warning::set aside ${file}: ${reasons.join("; ")}`);
    }
    writeFileSync(opt(args, "out") ?? "set-aside.json", JSON.stringify(setAside, null, 2));
    console.log(`${setAside.length} newly authored item(s) set aside for unverifiable evidence`);
    return;
  }
  if (cmd === "demote") {
    demote(CONTENT, args);
    return;
  }
  if (cmd === "pr-body") {
    const maxArg = opt(args, "max");
    const body = prBody({
      candidates: readJson(opt(args, "candidates")),
      receipt: readJson(opt(args, "receipt")),
      captured: splitIds(opt(args, "captured")),
      selected:
        opt(args, "selected") && existsSync(opt(args, "selected")) ? readJson(opt(args, "selected")) : [],
      before: opt(args, "before") ? readJson(opt(args, "before")) : null,
      after: opt(args, "after") ? readJson(opt(args, "after")) : null,
      dropped: (() => {
        const f = opt(args, "dropped") ?? "dropped.json";
        return existsSync(f) ? readJson(f) : [];
      })(),
      max: maxArg === undefined ? null : Number(maxArg),
    });
    console.log(body);
    return;
  }
  throw new Error(`unknown subcommand ${cmd}`);
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`replenish-prepare: ${e.message}`);
    process.exit(1);
  });
}
