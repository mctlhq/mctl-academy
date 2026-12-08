import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Whether the module at `url` is the program being run, as opposed to a module a test (or another script)
 * imported. Call it as `isMainModule(import.meta.url)`.
 *
 * Both sides are resolved with realpath. Node resolves the main module's symbolic links when it builds
 * `import.meta.url`, but leaves `process.argv[1]` as the shell spelled it, so a plain comparison of the two is
 * false when the script is reached through a link (macOS's /tmp is one, and so is a checkout mounted through a
 * link). The script then runs nothing, prints nothing and exits 0, which a gate reads as passed. Comparing
 * `import.meta.url` with `file://${argv[1]}` is wrong in one more way: the URL is percent-encoded and the path is
 * not, so a directory with a space in its name never matches.
 *
 * Fail closed: when the path the shell gave cannot be resolved, the answer is yes. A script that measures
 * nothing and says nothing is the worse mistake; the one that reaches this branch by mistake fails loudly on its
 * own input. No argv[1] at all (`node -e`, a REPL) is the only "no" that is not a comparison.
 *
 * @param {string} url the caller's import.meta.url
 * @param {string | undefined} [argv1] defaults to process.argv[1]
 * @returns {boolean}
 */
export function isMainModule(url, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(url));
  } catch {
    return true;
  }
}
