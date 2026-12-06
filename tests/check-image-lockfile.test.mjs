// scripts/check-image-lockfile.mjs: the built image holds exactly what bun.lock
// records for a production install (#752). The comparison runs here on
// synthetic trees; the command, and the lines of scripts/ci-image-smoke.sh that
// report it, run against a stand-in `docker`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkAppDir, compareInstall, parseLockfile, readInstalled } from "../scripts/lib/image-lockfile.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/check-image-lockfile.mjs", import.meta.url));
const LINUX = { os: "linux", cpu: "x64" };

// root -> a (-> shared@2, nested), @s/b (peer p, optional peers seen and unseen),
// plat (optional, this platform), mac (optional, another one); root -> shared@1.
// `tool` is a development dependency.
const PACKAGES = {
  a: ["a@1.0.0", { dependencies: { shared: "^2.0.0" } }],
  "a/shared": ["shared@2.0.0", {}],
  "@s/b": [
    "@s/b@1.1.0",
    {
      peerDependencies: { p: "*", seen: "*", unseen: "*" },
      optionalPeers: ["seen", "unseen"],
      optionalDependencies: { plat: "^1.0.0", mac: "^1.0.0" },
    },
  ],
  shared: ["shared@1.0.0", {}],
  p: ["p@3.0.0", {}],
  seen: ["seen@4.0.0", {}],
  plat: ["plat@1.0.0", { os: "linux", cpu: ["x64", "arm64"] }],
  mac: ["mac@1.0.0", { os: "darwin" }],
  tool: ["tool@9.0.0", {}],
};
const ROOT_DEPS = { a: "^1.0.0", "@s/b": "^1.0.0", shared: "^1.0.0" };

const INSTALLED = {
  a: "a@1.0.0",
  "a/shared": "shared@2.0.0",
  "@s/b": "@s/b@1.1.0",
  shared: "shared@1.0.0",
  p: "p@3.0.0",
  plat: "plat@1.0.0",
};

/**
 * A lockfile written the way bun writes one: JSON with trailing commas.
 * @param {Record<string, any>} [packages]
 * @param {Record<string, string>} [dependencies]
 */
function lockText(packages = PACKAGES, dependencies = ROOT_DEPS) {
  const commas = (value) => JSON.stringify(value, null, 2).replace(/([^[{,\s])(\n\s*[}\]])/g, "$1,$2");
  return commas({
    lockfileVersion: 1,
    configVersion: 1,
    workspaces: { "": { name: "fixture", dependencies, devDependencies: { tool: "^9.0.0" } } },
    packages: Object.fromEntries(
      Object.entries(packages).map(([key, [spec, meta]]) => [key, [spec, "", meta, "sha512-x"]]),
    ),
  });
}

/** @param {Record<string, any>} [packages] @param {Record<string, string>} [dependencies] */
const lock = (packages, dependencies) => parseLockfile(lockText(packages, dependencies));
/** @param {Record<string, string | null>} [changes] to INSTALLED; null removes a package */
const tree = (changes = {}) =>
  new Map(Object.entries({ ...INSTALLED, ...changes }).filter(([, spec]) => spec !== null));
/** @param {Record<string, string | null>} [changes] @param {Record<string, any>} [packages] */
const compare = (changes, packages) => compareInstall(lock(packages), tree(changes), LINUX);

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), "academy-image-lock-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(path, body) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
}

/**
 * Writes an /app copy holding `installed` and, unless null, a bun.lock.
 * @param {string} dir
 * @param {Record<string, string>} [installed]
 * @param {string | null} [bunLock]
 */
function appDir(dir, installed = INSTALLED, bunLock = lockText()) {
  for (const [key, spec] of Object.entries(installed)) {
    const folders = key.match(/(@[^/]+\/)?[^/]+/g);
    const at = spec.lastIndexOf("@");
    write(join(dir, "node_modules", folders.join("/node_modules/"), "package.json"), {
      name: spec.slice(0, at),
      version: spec.slice(at + 1),
    });
  }
  write(join(dir, "node_modules", ".bin", "ignored"), "");
  if (bunLock !== null) write(join(dir, "bun.lock"), bunLock);
  return dir;
}

test("trailing commas are dropped outside strings only", () => {
  const text = `{"lockfileVersion": 1, "workspaces": {"": {"dependencies": {"a": "1,}",},},},
    "packages": {"a": ["a@1.0.0", "", {"note": "x\\",]",}, "sha512-,}",],},}`;
  const parsed = parseLockfile(text);
  assert.equal(parsed.root.dependencies.a, "1,}");
  assert.equal(parsed.packages.a[2].note, 'x",]');
  assert.equal(parsed.packages.a[3], "sha512-,}");
});

test("a lockfile that cannot be read as one is an error", () => {
  const good = lockText();
  /** @type {[string, RegExp][]} */
  const cases = [
    ["", /JSON/],
    [good.slice(0, good.length / 2), /JSON/],
    [good.replace('"packages"', "packages"), /JSON/],
    ['{"lockfileVersion": 1, "packages": {,}}', /JSON/],
    [good.replace('"lockfileVersion": 1', '"lockfileVersion": 2'), /lockfileVersion 2/],
    [JSON.stringify({ lockfileVersion: 1, packages: {} }), /no production dependency/],
    [lockText(PACKAGES, {}), /no production dependency/],
    [JSON.stringify({ lockfileVersion: 1, workspaces: { "": { dependencies: ROOT_DEPS } } }), /"packages"/],
  ];
  for (const [text, message] of cases) {
    assert.throws(() => parseLockfile(text), message, text.slice(0, 80));
  }
});

test("an entry that cannot be compared with a package.json is an error", () => {
  for (const spec of ["shared@github:o/r#abc", "shared@workspace:packages/shared", "shared@^1.0.0"]) {
    assert.throws(() => compare({}, { ...PACKAGES, shared: [spec, {}] }), /entry "shared"/, spec);
  }
});

test("the repository's bun.lock parses and every production edge resolves", () => {
  const real = parseLockfile(readFileSync(new URL("../bun.lock", import.meta.url), "utf8"));
  // An install of every entry at its own key: only development packages are left over.
  const everything = new Map(Object.entries(real.packages).map(([key, entry]) => [key, entry[0]]));
  const problems = compareInstall(real, everything, LINUX);
  assert.ok(problems.length > 0, "development packages are not part of the production tree");
  assert.deepEqual(
    problems.filter((problem) => !/is installed, no production dependency/.test(problem)),
    [],
  );
  for (const name of Object.keys(real.root.dependencies)) {
    assert.ok(!problems.some((problem) => problem.startsWith(`unexpected: ${name}:`)), name);
  }
});

test("the locked production install is clean", () => {
  assert.deepEqual(compare(), []);
  // An optional peer may be installed, at the locked version.
  assert.deepEqual(compare({ seen: "seen@4.0.0" }), []);
});

test("a different version fails, at the top level and nested", () => {
  assert.deepEqual(compare({ p: "p@3.0.1" }), ["differs: p: bun.lock p@3.0.0, installed p@3.0.1"]);
  assert.deepEqual(compare({ "a/shared": "shared@2.1.0" }), [
    "differs: a/shared: bun.lock shared@2.0.0, installed shared@2.1.0",
  ]);
  assert.deepEqual(compare({ seen: "seen@4.0.1" }), [
    "differs: seen: bun.lock seen@4.0.0, installed seen@4.0.1",
  ]);
  assert.deepEqual(compare({ p: "q@3.0.0" }), ["differs: p: bun.lock p@3.0.0, installed q@3.0.0"]);
});

test("two versions swapped between their places fail", () => {
  const problems = compare({ shared: "shared@2.0.0", "a/shared": "shared@1.0.0" });
  assert.equal(problems.length, 2, problems.join("\n"));
});

test("an installed package that bun.lock does not have fails, at any depth", () => {
  assert.deepEqual(compare({ stray: "stray@1.0.0" }), [
    "unexpected: stray: stray@1.0.0 is installed, not in bun.lock",
  ]);
  assert.deepEqual(compare({ "a/shared/stray": "stray@1.0.0" }), [
    "unexpected: a/shared/stray: stray@1.0.0 is installed, not in bun.lock",
  ]);
  assert.deepEqual(compare({ unseen: "unseen@1.0.0" }), [
    "unexpected: unseen: unseen@1.0.0 is installed, not in bun.lock",
  ]);
});

test("a package no production dependency leads to fails", () => {
  assert.deepEqual(compare({ tool: "tool@9.0.0" }), [
    "unexpected: tool: tool@9.0.0 is installed, no production dependency in bun.lock leads to it",
  ]);
});

test("a package bun.lock requires and the image lacks fails", () => {
  // A nested one resolves to the other version above it.
  assert.deepEqual(compare({ "a/shared": null }), [
    "differs: shared: bun.lock shared@2.0.0, installed shared@1.0.0",
  ]);
  for (const [key, spec] of [
    ["a", "a@1.0.0"],
    ["p", "p@3.0.0"],
    ["plat", "plat@1.0.0"],
  ]) {
    const problems = compare({ [key]: null });
    assert.ok(
      problems.some((problem) => problem.startsWith(`missing: ${spec}, needed by `)),
      `${key}: ${problems.join("\n")}`,
    );
  }
  // The platform decides which optional dependencies are owed.
  assert.deepEqual(compareInstall(lock(), tree({ plat: null }), { os: "linux", cpu: "ia32" }), []);
  assert.match(
    compareInstall(lock(), tree(), { os: "darwin", cpu: "x64" }).join("\n"),
    /missing: mac@1\.0\.0/,
  );
});

test("a required name bun.lock has no entry for fails", () => {
  const without = Object.fromEntries(Object.entries(PACKAGES).filter(([key]) => key !== "p"));
  assert.deepEqual(compare({ p: null }, without), ["bun.lock has no entry for p, needed by @s/b@1.1.0"]);
});

test("where a package sits is not compared, only what each dependant resolves", () => {
  // bun.lock nests the production version under `a` because a development one
  // holds the top; an install without that one may put it there.
  const packages = {
    a: ["a@1.0.0", { dependencies: { dep: "^2.0.0" } }],
    "a/dep": ["dep@2.0.0", {}],
    dep: ["dep@1.0.0", {}],
  };
  const parsed = lock(packages, { a: "^1.0.0" });
  const hoisted = new Map([
    ["a", "a@1.0.0"],
    ["dep", "dep@2.0.0"],
  ]);
  assert.deepEqual(compareInstall(parsed, hoisted, LINUX), []);
});

test("the installed tree is read with its nested and scoped packages", (t) => {
  const dir = appDir(tmp(t));
  assert.deepEqual([...readInstalled(dir)].sort(), Object.entries(INSTALLED).sort());
});

test("an install that cannot be read is an error, never a shorter list", (t) => {
  const broken = (mutate, message) => {
    const dir = appDir(tmp(t));
    mutate(join(dir, "node_modules"));
    assert.throws(() => readInstalled(dir), message);
  };
  broken((nm) => rmSync(nm, { recursive: true }), /ENOENT/);
  broken((nm) => {
    rmSync(nm, { recursive: true });
    mkdirSync(nm);
  }, /no installed package/);
  broken((nm) => rmSync(join(nm, "p", "package.json")), /p\/package\.json: cannot read or parse/);
  broken((nm) => write(join(nm, "a", "node_modules", "shared", "package.json"), "{"), /cannot read or parse/);
  broken((nm) => write(join(nm, "@s", "b", "package.json"), { name: "@s/b" }), /no name and version/);
  broken((nm) => symlinkSync(join(nm, "p"), join(nm, "linked")), /linked: not a package directory/);
  broken((nm) => write(join(nm, "stray-file"), ""), /stray-file: not a package directory/);
  broken((nm) => write(join(nm, "p", "node_modules"), ""), /ENOTDIR/);
});

test("the image must carry the lockfile it is compared with", (t) => {
  const bytes = Buffer.from(lockText());
  assert.deepEqual(checkAppDir(appDir(tmp(t)), bytes, LINUX), { packages: 6, problems: [] });
  assert.deepEqual(checkAppDir(appDir(tmp(t), INSTALLED, null), bytes, LINUX).problems, [
    "the image has no /app/bun.lock: its dependencies were not installed from the lockfile",
  ]);
  assert.deepEqual(checkAppDir(appDir(tmp(t), INSTALLED, `${lockText()}\n`), bytes, LINUX).problems, [
    "the image's /app/bun.lock is not the lockfile it is compared with",
  ]);
  const dir = appDir(tmp(t), INSTALLED, null);
  mkdirSync(join(dir, "bun.lock"));
  assert.throws(() => checkAppDir(dir, bytes, LINUX), /EISDIR/);
});

test("any other node_modules under /app fails, each one named", (t) => {
  const dir = appDir(tmp(t));
  const pkg = { name: "hono", version: "0.0.1" };
  write(join(dir, "server", "node_modules", "hono", "package.json"), pkg);
  write(join(dir, "client", "src", "seo", "node_modules", "hono", "package.json"), pkg);
  // Empty, and inside a folder of a package that is not the package's own.
  mkdirSync(join(dir, "shared", "node_modules"), { recursive: true });
  write(join(dir, "node_modules", "p", "lib", "node_modules", "hono", "package.json"), pkg);
  write(join(dir, "node_modules", ".cache", "node_modules", "hono", "package.json"), pkg);
  mkdirSync(join(dir, "content"));
  symlinkSync(join("..", "node_modules"), join(dir, "content", "node_modules"));
  // A file of that name holds no packages.
  write(join(dir, "migrations", "node_modules"), "");
  const result = checkAppDir(dir, Buffer.from(lockText()), LINUX);
  assert.deepEqual(
    result.problems,
    [
      "client/src/seo/node_modules",
      "content/node_modules",
      "node_modules/.cache/node_modules",
      "node_modules/p/lib/node_modules",
      "server/node_modules",
      "shared/node_modules",
    ].map((path) => `unexpected: ${path}: a node_modules outside the installed tree, compared with nothing`),
  );
});

test("a symbolic link where the copy is read is an error, never followed", (t) => {
  // Each link leads to a good file or tree outside the copy: following it would
  // compare something that is not in the image, and pass.
  for (const path of [
    ["node_modules"],
    ["node_modules", "a", "node_modules"],
    ["node_modules", "p", "package.json"],
    ["bun.lock"],
  ]) {
    const dir = appDir(tmp(t));
    const outside = join(tmp(t), "outside");
    renameSync(join(dir, ...path), outside);
    symlinkSync(outside, join(dir, ...path));
    assert.throws(
      () => checkAppDir(dir, Buffer.from(lockText()), LINUX),
      /a symbolic link, which would be followed outside the image/,
      path.join("/"),
    );
  }
});

// A `docker` that serves a directory as the image's /app and records its calls.
const FAKE_DOCKER = `#!/bin/sh
echo "$@" >> "$FAKE_LOG"
if [ "$1" = "$FAKE_FAIL" ]; then echo "fake docker: $1 failed" >&2; exit 125; fi
case "$1" in
  image) echo "\${FAKE_PLATFORM:-linux amd64}" ;;
  create) echo fake-container ;;
  cp) cp -R "$FAKE_APP/." "$3" ;;
  rm) ;;
  *) exit 99 ;;
esac
`;

/**
 * An /app copy, a lockfile to compare it with and the stand-in `docker`.
 * @param {import("node:test").TestContext} t
 * @param {{ installed?: Record<string, string>, copy?: string | null, against?: string | null,
 *   env?: Record<string, string>, broken?: string }} [options]
 */
function standIn(
  t,
  { installed = INSTALLED, copy = lockText(), against = lockText(), env = {}, broken } = {},
) {
  const dir = tmp(t);
  const app = appDir(join(dir, "app"), installed, copy);
  if (broken) write(join(app, broken), "{");
  write(join(dir, "bin", "docker"), FAKE_DOCKER);
  chmodSync(join(dir, "bin", "docker"), 0o755);
  const lockPath = join(dir, "bun.lock");
  if (against !== null) write(lockPath, against);
  const log = join(dir, "calls");
  return {
    lockPath,
    log,
    env: {
      ...process.env,
      PATH: `${join(dir, "bin")}:${process.env.PATH}`,
      FAKE_APP: app,
      FAKE_LOG: log,
      ...env,
    },
  };
}

/**
 * @param {import("node:test").TestContext} t
 * @param {Parameters<typeof standIn>[1] & { args?: string[], script?: string }} [options]
 */
function runCli(t, { args, script = SCRIPT, ...options } = {}) {
  const { env, lockPath, log } = standIn(t, options);
  const run = spawnSync(process.execPath, [script, ...(args ?? ["academy:test", lockPath])], {
    encoding: "utf8",
    env,
  });
  let calls;
  try {
    calls = readFileSync(log, "utf8").trim().split("\n");
  } catch {
    calls = [];
  }
  return { status: run.status, out: `${run.stdout}${run.stderr}`, calls };
}

/**
 * A copy of the command reached through a linked directory, and through a linked
 * file. Copied, so that no link of a test leads into the repository.
 * @param {import("node:test").TestContext} t
 */
function linkedCommand(t) {
  const dir = tmp(t);
  const real = join(dir, "real");
  for (const file of ["scripts/check-image-lockfile.mjs", "scripts/lib/image-lockfile.mjs"]) {
    mkdirSync(dirname(join(real, file)), { recursive: true });
    cpSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), join(real, file));
  }
  // The default lockfile: the one beside the scripts.
  write(join(real, "bun.lock"), lockText());
  symlinkSync(real, join(dir, "linked"));
  const script = join(dir, "check.mjs");
  symlinkSync(join(real, "scripts", "check-image-lockfile.mjs"), script);
  return { scripts: join(dir, "linked", "scripts"), script };
}

test("command: a matching image exits 0 and the container is never started", (t) => {
  const run = runCli(t);
  assert.equal(run.status, 0, run.out);
  assert.match(run.out, /6 installed packages, all as bun\.lock records/);
  assert.deepEqual(
    run.calls.map((call) => call.split(" ")[0]),
    ["image", "create", "cp", "rm"],
  );
  assert.match(run.calls[1], /^create --platform linux\/amd64 academy:test$/);
});

test("command: a differing image exits 1 and names the packages", (t) => {
  const run = runCli(t, { installed: { ...INSTALLED, p: "p@3.0.1", stray: "stray@1.0.0" }, copy: null });
  assert.equal(run.status, 1, run.out);
  assert.match(run.out, /3 problem\(s\)/);
  assert.match(run.out, /differs: p: bun\.lock p@3\.0\.0, installed p@3\.0\.1/);
  assert.match(run.out, /unexpected: stray: stray@1\.0\.0/);
  assert.match(run.out, /no \/app\/bun\.lock/);
});

test("command: a comparison that could not be made exits 2, never 0", (t) => {
  /** @type {[string, Parameters<typeof runCli>[1]][]} */
  const cases = [
    ["image inspect fails", { env: { FAKE_FAIL: "image" } }],
    ["the container cannot be created", { env: { FAKE_FAIL: "create" } }],
    ["the files cannot be copied", { env: { FAKE_FAIL: "cp" } }],
    ["unknown platform", { env: { FAKE_PLATFORM: "linux mips" } }],
    ["no lockfile to compare with", { against: null }],
    ["unparsable lockfile", { against: "{" }],
    ["unparsable package.json", { broken: "node_modules/p/package.json" }],
  ];
  for (const [label, options] of cases) {
    const run = runCli(t, options);
    assert.equal(run.status, 2, `${label}: ${run.out}`);
    assert.match(run.out, /could not compare/, label);
    assert.doesNotMatch(run.out, /all as bun\.lock records/, label);
  }
  const copyFailed = runCli(t, { env: { FAKE_FAIL: "cp" } });
  assert.equal(copyFailed.calls.at(-1), "rm -f fake-container", "the container is removed");
  const usage = runCli(t, { args: [] });
  assert.equal(usage.status, 2, usage.out);
});

test("command: reached through a symbolic link it compares all the same", (t) => {
  const linked = linkedCommand(t);
  for (const script of [join(linked.scripts, "check-image-lockfile.mjs"), linked.script]) {
    const failed = runCli(t, { script, env: { FAKE_FAIL: "image" } });
    assert.equal(failed.status, 2, `${script}: ${failed.out}`);
    assert.match(failed.out, /could not compare/, script);
    const differs = runCli(t, { script, installed: { ...INSTALLED, p: "p@3.0.1" } });
    assert.equal(differs.status, 1, `${script}: ${differs.out}`);
    assert.match(differs.out, /differs: p: /, script);
    const same = runCli(t, { script });
    assert.equal(same.status, 0, `${script}: ${same.out}`);
    assert.match(same.out, /all as bun\.lock records/, script);
  }
});

test("command: a node_modules elsewhere under /app exits 1 and is named", (t) => {
  const { env, lockPath } = standIn(t);
  write(join(env.FAKE_APP, "server", "node_modules", "hono", "package.json"), {
    name: "hono",
    version: "0.0.1",
  });
  const run = spawnSync(process.execPath, [SCRIPT, "academy:test", lockPath], { encoding: "utf8", env });
  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.match(run.stderr, /unexpected: server\/node_modules: /);
});

const SMOKE = readFileSync(new URL("../scripts/ci-image-smoke.sh", import.meta.url), "utf8");

/**
 * Runs the smoke script's own `check` function and lockfile lines, as the end of
 * that script, with `$0` in the directory given.
 * @param {string} scripts
 * @param {NodeJS.ProcessEnv} env
 */
function runSmokeLines(scripts, env) {
  const check = SMOKE.match(/^check\(\) \{.*?^\}$/ms)?.[0];
  const lines = SMOKE.match(/^# The image holds exactly what bun\.lock records.*?(?=^exit "\$fail"$)/ms)?.[0];
  assert.ok(check && lines?.includes("check-image-lockfile.mjs"), "the smoke script's lockfile lines");
  const body = ["set -euo pipefail", "fail=0", "IMAGE=academy:test", check, lines, 'exit "$fail"'];
  const run = spawnSync("bash", ["-c", body.join("\n"), join(scripts, "ci-image-smoke.sh")], {
    encoding: "utf8",
    env,
  });
  return { status: run.status, out: `${run.stdout}${run.stderr}` };
}

test("smoke lines: exit 0 without the verdict on this image is a failure", (t) => {
  const verdict = (image, count) =>
    `console.log("check-image-lockfile: ${image}: ${count} installed packages, all as bun.lock records.");`;
  /** @type {[string, string, number, RegExp][]} */
  const cases = [
    ["says nothing", "", 1, /FAIL installed dependencies: exit 0 without a verdict/],
    ["says something else", 'console.log("done");', 1, /FAIL .* without a verdict/],
    ["verdict on another image", verdict("other:tag", 6), 1, /FAIL .* without a verdict/],
    ["verdict on no package", verdict("academy:test", 0), 1, /FAIL .* without a verdict/],
    ["verdict", verdict("academy:test", 6), 0, /ok {3}installed dependencies match bun\.lock \(exit 0\)/],
    [
      "verdict, then a failure",
      `${verdict("academy:test", 6)} process.exitCode = 1;`,
      1,
      /FAIL .*\(exit 1\)/,
    ],
    ["could not compare", "process.exitCode = 2;", 1, /FAIL .*\(exit 2\)/],
  ];
  for (const [label, body, status, line] of cases) {
    const scripts = tmp(t);
    write(join(scripts, "check-image-lockfile.mjs"), body);
    const run = runSmokeLines(scripts, process.env);
    assert.equal(run.status, status, `${label}: ${run.out}`);
    assert.match(run.out, line, label);
  }
  const gone = runSmokeLines(tmp(t), process.env);
  assert.equal(gone.status, 1, gone.out);
  assert.match(gone.out, /FAIL installed dependencies/);
});

test("smoke lines: the command through a linked directory passes only a matching image", (t) => {
  const { scripts } = linkedCommand(t);
  const failed = runSmokeLines(scripts, standIn(t, { env: { FAKE_FAIL: "image" } }).env);
  assert.equal(failed.status, 1, failed.out);
  assert.match(failed.out, /FAIL installed dependencies match bun\.lock \(exit 2\)/);
  const same = runSmokeLines(scripts, standIn(t).env);
  assert.equal(same.status, 0, same.out);
  assert.match(same.out, /6 installed packages, all as bun\.lock records/);
  assert.match(same.out, /ok {3}installed dependencies match bun\.lock \(exit 0\)/);
});
