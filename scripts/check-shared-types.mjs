// Conformance of shared/progress.d.mts with shared/progress.mjs.
//
// A check that imports "./progress.mjs" inside tsc is vacuous: TypeScript
// resolves that specifier to the sibling progress.d.mts, so the declarations
// get compared with themselves. Instead this emits declarations from the
// JSDoc of progress.mjs into a temporary directory and requires every export
// to be mutually assignable with the hand-written progress.d.mts, and both
// files to export the same names. Run by `bun run typecheck`.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
const work = mkdtempSync(join(tmpdir(), "shared-types-"));

function run(args) {
  execFileSync(process.execPath, [tsc, ...args], { cwd: root, stdio: "inherit" });
}

try {
  const implDir = join(work, "impl");
  run([
    join(root, "shared", "progress.mjs"),
    "--allowJs",
    "--declaration",
    "--emitDeclarationOnly",
    "--skipLibCheck",
    "--target",
    "ES2023",
    "--module",
    "ESNext",
    "--moduleResolution",
    "bundler",
    "--outDir",
    implDir,
  ]);
  const check = join(work, "check.mts");
  writeFileSync(
    check,
    `import type * as Impl from ${JSON.stringify(join(implDir, "progress.d.mts"))};
import type * as Decl from ${JSON.stringify(join(root, "shared", "progress.d.mts"))};
type Eq<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type I = typeof Impl;
type D = typeof Decl;
const sameNames: Eq<keyof I, keyof D> = true;
type Each = { [K in keyof D & keyof I]: Eq<I[K], D[K]> };
const sameSignatures: { [K in keyof Each]: true } = null as unknown as Each;
export { sameNames, sameSignatures };
`,
  );
  run([
    check,
    "--noEmit",
    "--strict",
    "--skipLibCheck",
    "--target",
    "ES2023",
    "--module",
    "ESNext",
    "--moduleResolution",
    "bundler",
    "--allowImportingTsExtensions",
  ]);
  console.log("shared/progress.d.mts conforms to shared/progress.mjs");
} catch {
  console.error("shared/progress.d.mts and shared/progress.mjs disagree (see the tsc errors above)");
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
