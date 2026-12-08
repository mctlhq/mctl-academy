// The "is this file the program being run" guard of the scripts under scripts/ and the runnable test helpers.
//
// The guard used to be spelled `process.argv[1] === fileURLToPath(import.meta.url)` (and two other ways). Node
// resolves symbolic links in import.meta.url but not in argv[1], so a script reached through a link ran nothing,
// printed nothing and exited 0, which a CI gate reads as passed. These tests hold the shared guard to the
// behaviour, and hold every script and helper to the shared guard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainModule } from "../scripts/lib/entry-point.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const SCRIPTS = join(REPO, "scripts");

/** Every .mjs under `dir`, as repo-relative paths. */
function scriptFiles(dir = SCRIPTS) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? scriptFiles(join(dir, e.name))
      : e.name.endsWith(".mjs")
        ? [relative(REPO, join(dir, e.name))]
        : [],
  );
}

/** The scripts whose top level is guarded by the shared helper. */
const GUARDED = scriptFiles().filter((f) =>
  readFileSync(join(REPO, f), "utf8").includes("isMainModule(import.meta.url)"),
);

function scratch() {
  return realpathSync(mkdtempSync(join(tmpdir(), "academy-entry-")));
}

function run(file, args = [], env = {}) {
  const r = spawnSync(process.execPath, [file, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 60_000,
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

test("isMainModule: the program, a link to it, a relative path, a path with a space", () => {
  const dir = scratch();
  try {
    const spaced = join(dir, "a dir");
    mkdirSync(spaced);
    const real = join(spaced, "main.mjs");
    writeFileSync(real, "");
    const url = pathToFileURL(real).href;
    assert.equal(isMainModule(url, real), true, "the same path");
    const link = join(dir, "link.mjs");
    symlinkSync(real, link);
    assert.equal(isMainModule(url, link), true, "a symlink to the file");
    const linkedDir = join(dir, "linked-dir");
    symlinkSync(spaced, linkedDir);
    assert.equal(isMainModule(url, join(linkedDir, "main.mjs")), true, "a symlinked directory");
    assert.equal(isMainModule(url, relative(process.cwd(), real)), true, "a path relative to the cwd");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isMainModule: another file, no argv[1], and an unresolvable path", () => {
  const dir = scratch();
  try {
    const real = join(dir, "main.mjs");
    const other = join(dir, "other.mjs");
    writeFileSync(real, "");
    writeFileSync(other, "");
    const url = pathToFileURL(real).href;
    assert.equal(isMainModule(url, other), false, "a different file is the program");
    assert.equal(isMainModule(url, undefined), false, "no argv[1], as under node -e");
    assert.equal(isMainModule(url, ""), false);
    // Fail closed: a path that cannot be resolved must run the script, not skip it silently.
    assert.equal(isMainModule(url, join(dir, "missing.mjs")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no script or helper compares argv[1] itself: the shared guard is the only spelling", () => {
  const raw = [];
  const swept = ["scripts", "tests/helpers", "tests/session-app"].flatMap((d) => scriptFiles(join(REPO, d)));
  for (const f of swept) {
    if (f === "scripts/lib/entry-point.mjs") continue;
    readFileSync(join(REPO, f), "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (/^\s*(\*|\/\/)/.test(line)) return; // prose may name the pitfall
        if (/argv1 = process\.argv\[1\]/.test(line)) return; // a default parameter, passed on to the helper
        if (/process\.argv\[1\]|file:\/\/\$\{/.test(line)) raw.push(`${f}:${i + 1}: ${line.trim()}`);
      });
  }
  assert.deepEqual(raw, []);
});

test("the sweep sees the guarded scripts", () => {
  // A rename of the helper call would empty GUARDED and silently turn the loops below into no-ops.
  for (const f of [
    "scripts/verify-evidence.mjs",
    "scripts/bench/progress-plan-latency.mjs",
    "scripts/check-mctlhq-pins.mjs",
  ]) {
    assert.ok(GUARDED.includes(f), `${f} is guarded`);
  }
  assert.ok(GUARDED.length >= 15, `found ${GUARDED.length}`);
});

test("importing a guarded script runs none of it", () => {
  const dir = scratch();
  try {
    for (const f of GUARDED) {
      const stub = join(dir, "stub.mjs");
      writeFileSync(stub, `await import(${JSON.stringify(pathToFileURL(join(REPO, f)).href)});\n`);
      const r = run(stub, [], { R2_ACCOUNT_ID: "", R2_ACCESS_KEY_ID: "", R2_SECRET_ACCESS_KEY: "" });
      assert.deepEqual(r, { code: 0, out: "" }, `${f} when imported`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify-evidence runs when reached through a symlink", () => {
  const dir = scratch();
  try {
    const content = join(dir, "content");
    mkdirSync(content);
    const link = join(dir, "verify-evidence.mjs");
    symlinkSync(join(SCRIPTS, "verify-evidence.mjs"), link);
    const r = run(link, [], {
      ACADEMY_CONTENT_DIR: content,
      R2_ACCOUNT_ID: "",
      R2_ACCESS_KEY_ID: "",
      R2_SECRET_ACCESS_KEY: "",
    });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Evidence verification passed: 0 citation\(s\) verified/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a bench reached through a symlink reports its usage error instead of exiting 0", () => {
  const dir = scratch();
  try {
    const link = join(dir, "progress-plan-latency.mjs");
    symlinkSync(join(SCRIPTS, "bench", "progress-plan-latency.mjs"), link);
    const r = run(link, ["not-an-era"]);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /usage: progress-plan-latency\.mjs \[legacy\|modern\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a gate reached through a symlink still fails on a violation", () => {
  const dir = scratch();
  try {
    const tree = join(dir, "tree");
    mkdirSync(tree);
    writeFileSync(join(tree, "package.json"), JSON.stringify({ dependencies: { "@mctlhq/ui": "^0.21.0" } }));
    const link = join(dir, "check-mctlhq-pins.mjs");
    symlinkSync(join(SCRIPTS, "check-mctlhq-pins.mjs"), link);
    const r = run(link, [tree]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /@mctlhq\/ui/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fixture writer reached through a symlinked directory asks for --write instead of exiting 0", () => {
  const dir = scratch();
  try {
    const linked = join(dir, "repo");
    symlinkSync(REPO, linked);
    for (const name of ["mcp-dashboard-wire.mjs", "study-plan-pins.mjs"]) {
      // The helpers write a temporary catalog while loading; TMPDIR keeps it inside the directory removed below.
      const r = run(join(linked, "tests", "helpers", name), [], { TMPDIR: dir });
      assert.equal(r.code, 2, `${name}: ${r.out}`);
      assert.ok(r.out.includes(`usage: node tests/helpers/${name} --write`), r.out);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
