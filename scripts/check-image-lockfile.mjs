#!/usr/bin/env node
/**
 * Fails when a built image does not hold what bun.lock records for a
 * production install (#752).
 *
 * The runner stage of the Dockerfile once copied `package*.json`, which does
 * not match bun.lock, and `bun install --frozen-lockfile` with no lockfile
 * resolves the ranges of package.json instead of failing. Release 0.1.129 ran
 * on versions no suite had run on.
 *
 * What is compared, and what counts as a difference, is in
 * scripts/lib/image-lockfile.mjs. This file only runs it, and runs it
 * unconditionally. It must not ask whether it is the main module: comparing
 * `process.argv[1]` with its own path is false when it is reached through a
 * symbolic link, and the process then ends with status 0, nothing compared.
 *
 * Fail closed: a container that cannot be created or copied from, and a
 * lockfile or package.json that cannot be read or parsed, mean the comparison
 * was not made. That is never "no differences".
 *
 * Exit status: 0 the same, 1 different, 2 the comparison could not be made.
 *
 * Usage: node scripts/check-image-lockfile.mjs <image> [lockfile]
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkAppDir } from "./lib/image-lockfile.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// Docker's names for a platform -> the ones in a package's `os` and `cpu`.
const OS = { linux: "linux" };
const CPU = { amd64: "x64", arm64: "arm64" };

/** @param {string[]} args */
const docker = (...args) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/**
 * Copies /app out of a container that is created and never started, so nothing
 * in the image runs to describe itself.
 * @param {string} image
 * @param {string} dest
 */
function copyApp(image, dest) {
  const [os, arch] = docker("image", "inspect", "--format", "{{.Os}} {{.Architecture}}", image).split(" ");
  if (!OS[os] || !CPU[arch]) throw new Error(`unknown image platform ${os}/${arch}`);
  const id = docker("create", "--platform", `${os}/${arch}`, image);
  try {
    docker("cp", `${id}:/app/.`, dest);
  } finally {
    docker("rm", "-f", id);
  }
  return { os: OS[os], cpu: CPU[arch] };
}

/** @param {string[]} argv @returns {number} the exit status */
function main(argv) {
  const [image, lockPath = join(ROOT, "bun.lock")] = argv;
  if (!image) {
    console.error("usage: node scripts/check-image-lockfile.mjs <image> [lockfile]");
    return 2;
  }
  let result;
  let work;
  try {
    const lockBytes = readFileSync(lockPath);
    work = mkdtempSync(join(tmpdir(), "academy-image-lock-"));
    const platform = copyApp(image, work);
    result = checkAppDir(work, lockBytes, platform);
  } catch (err) {
    console.error(`check-image-lockfile: could not compare ${image} with ${lockPath}: ${err.message}`);
    return 2;
  } finally {
    if (work) rmSync(work, { recursive: true, force: true });
  }
  if (result.problems.length > 0) {
    console.error(
      `check-image-lockfile: ${image} (${result.packages} installed packages) is not what ${lockPath} records, ` +
        `${result.problems.length} problem(s):\n  ${result.problems.join("\n  ")}`,
    );
    return 1;
  }
  // scripts/ci-image-smoke.sh reads this line: exit status 0 without it is not a pass.
  console.log(
    `check-image-lockfile: ${image}: ${result.packages} installed packages, all as bun.lock records.`,
  );
  return 0;
}

process.exitCode = main(process.argv.slice(2));
