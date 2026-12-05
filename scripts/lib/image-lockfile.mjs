/**
 * The comparison behind scripts/check-image-lockfile.mjs: what a copy of a
 * built image's /app holds against what bun.lock records for a production
 * install (#752).
 *
 * Compared edge by edge from the root `dependencies` of the lockfile: the
 * version bun.lock gives a package for a name against the version that name
 * resolves to from the same package in the image. Edges rather than directory
 * paths, because where bun places a package is a hoisting detail that differs
 * between bun releases. A failure is any of:
 *   - a name that resolves to another version than the locked one;
 *   - a dependency, required peer or optional dependency for the image's
 *     platform that is not installed;
 *   - an installed package, at any depth, that no such edge leads to;
 *   - any other node_modules under /app, one that is not the root one or a
 *     package's own. Nothing in it is compared.
 *
 * The image must also carry the lockfile it was installed from. A build that
 * resolves ranges matches the lockfile for as long as nothing newer has been
 * published, so versions alone cannot show that the lockfile copy is gone.
 *
 * Fail closed: a lockfile, directory or package.json that cannot be read or
 * parsed throws, because the comparison was not made. So does a symbolic link
 * where something is read: it would be followed on the machine that holds the
 * copy, not inside the image.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// A registry version and nothing else: a git, file, tarball or workspace entry
// cannot be compared with the name and version of an installed package.json.
const REGISTRY_SPEC = /^(@[^/@]+\/)?[^/@]+@\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/** @param {unknown} value */
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The package folders along a key such as "a/@scope/b".
 * @param {string} key
 * @returns {string[]}
 */
const foldersOf = (key) => key.match(/(@[^/]+\/)?[^/]+/g) ?? [];

/**
 * bun.lock is JSON with trailing commas. Strings are matched first, so a comma
 * inside one is never touched; anything else that is not JSON still throws.
 * @param {string} text
 * @returns {{ root: Record<string, any>, packages: Record<string, any> }}
 */
export function parseLockfile(text) {
  const json = text.replace(/("(?:[^"\\]|\\.)*")|(?<![[{,]\s*),(?=\s*[}\]])/g, (_, string) => string ?? "");
  const lock = JSON.parse(json);
  if (!isObject(lock) || lock.lockfileVersion !== 1) {
    throw new Error(`unsupported lockfileVersion ${JSON.stringify(lock?.lockfileVersion)}, expected 1`);
  }
  const root = lock.workspaces?.[""];
  if (!isObject(root) || !isObject(root.dependencies) || Object.keys(root.dependencies).length === 0) {
    throw new Error("the lockfile names no production dependency of the root package");
  }
  if (!isObject(lock.packages)) throw new Error('the lockfile has no "packages" object');
  return { root, packages: lock.packages };
}

/** @param {string} path */
function statIfPresent(path) {
  try {
    return lstatSync(path);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

/** @param {string} path throws when it is missing or is a symbolic link */
function refuseLink(path) {
  if (lstatSync(path).isSymbolicLink()) {
    throw new Error(`${path}: a symbolic link, which would be followed outside the image`);
  }
}

/**
 * Every package installed under `<appDir>/node_modules`, nested ones included,
 * keyed the way bun.lock keys them ("glob/minimatch").
 * @param {string} appDir
 * @returns {Map<string, string>} key -> "name@version"
 */
export function readInstalled(appDir) {
  const installed = new Map();
  const walk = (dir, parent) => {
    refuseLink(dir);
    /** @type {[string, import("node:fs").Dirent][]} */
    const folders = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      // .bin, .cache and the like are not packages.
      if (entry.name.startsWith(".")) continue;
      if (entry.name.startsWith("@") && entry.isDirectory()) {
        for (const inner of readdirSync(join(dir, entry.name), { withFileTypes: true })) {
          folders.push([`${entry.name}/${inner.name}`, inner]);
        }
      } else {
        folders.push([entry.name, entry]);
      }
    }
    for (const [folder, entry] of folders) {
      const path = join(dir, folder);
      if (!entry.isDirectory()) throw new Error(`${path}: not a package directory`);
      const manifest = join(path, "package.json");
      let pkg;
      try {
        refuseLink(manifest);
        pkg = JSON.parse(readFileSync(manifest, "utf8"));
      } catch (err) {
        throw new Error(`${manifest}: cannot read or parse: ${err.message}`, { cause: err });
      }
      if (typeof pkg?.name !== "string" || typeof pkg.version !== "string") {
        throw new Error(`${manifest}: no name and version`);
      }
      const key = parent ? `${parent}/${folder}` : folder;
      installed.set(key, `${pkg.name}@${pkg.version}`);
      const nested = join(path, "node_modules");
      if (statIfPresent(nested)) walk(nested, key);
    }
  };
  walk(join(appDir, "node_modules"), "");
  if (installed.size === 0) throw new Error(`${join(appDir, "node_modules")}: no installed package found`);
  return installed;
}

/**
 * The node_modules under `appDir` that readInstalled does not walk: any but the
 * root one and those of the packages it found. Code beside such a directory
 * resolves from it first.
 * @param {string} appDir
 * @param {Map<string, string>} installed from readInstalled
 * @returns {string[]} paths relative to appDir
 */
function otherNodeModules(appDir, installed) {
  const walked = new Set(["node_modules"]);
  for (const key of installed.keys()) {
    walked.add(`node_modules/${foldersOf(key).join("/node_modules/")}/node_modules`);
  }
  const found = [];
  const scan = (dir) => {
    for (const entry of readdirSync(join(appDir, dir), { withFileTypes: true })) {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.name === "node_modules" && !walked.has(path)) {
        // A link counts too: Node resolves through it.
        if (entry.isDirectory() || entry.isSymbolicLink()) found.push(path);
      } else if (entry.isDirectory()) {
        scan(path);
      }
    }
  };
  scan("");
  return found.sort();
}

/**
 * Node's resolution over keys such as "a/@scope/b": the deepest `<parent>/name`
 * that exists, down to `name` itself.
 * @param {(key: string) => boolean} has
 * @param {string} from
 * @param {string} name
 */
function resolveFrom(has, from, name) {
  const parents = foldersOf(from);
  for (let depth = parents.length; depth >= 0; depth--) {
    const key = [...parents.slice(0, depth), name].join("/");
    if (has(key)) return key;
  }
  return null;
}

/** @param {Record<string, any>} packages @param {string} key */
function lockEntry(packages, key) {
  const entry = packages[key];
  if (!Array.isArray(entry) || !REGISTRY_SPEC.test(entry[0]) || !isObject(entry[2])) {
    throw new Error(`bun.lock entry "${key}" is not a registry package this check can compare`);
  }
  return { spec: /** @type {string} */ (entry[0]), meta: /** @type {Record<string, any>} */ (entry[2]) };
}

/** What a package asks for by name, and how badly. */
function edges(meta) {
  const kinds = new Map();
  const optionalPeers = new Set(meta.optionalPeers ?? []);
  for (const name of Object.keys(meta.peerDependencies ?? {})) {
    kinds.set(name, optionalPeers.has(name) ? "optionalPeer" : "required");
  }
  for (const name of Object.keys(meta.dependencies ?? {})) kinds.set(name, "required");
  for (const name of Object.keys(meta.optionalDependencies ?? {})) kinds.set(name, "optional");
  return kinds;
}

/**
 * npm's `os` and `cpu` lists: "!x" excludes x; otherwise a listed value is
 * required, when any is listed.
 * @param {string | string[] | undefined} list
 * @param {string} value
 */
function admits(list, value) {
  if (list === undefined) return true;
  const items = [list].flat();
  if (items.includes(`!${value}`)) return false;
  const only = items.filter((item) => !item.startsWith("!"));
  return only.length === 0 || only.includes(value);
}

/**
 * @param {{ root: Record<string, any>, packages: Record<string, any> }} lock
 * @param {Map<string, string>} installed from readInstalled
 * @param {{ os: string, cpu: string }} platform the image's, in package.json terms
 * @returns {string[]} problems, empty when the install is the locked one
 */
export function compareInstall(lock, installed, platform) {
  const problems = new Map();
  const report = (id, text) => problems.has(id) || problems.set(id, text);
  const reached = new Set();
  const visited = new Set();
  const queue = [{ lockKey: "", installedKey: "", meta: lock.root, who: "the root package" }];
  for (let i = 0; i < queue.length; i++) {
    const { lockKey, installedKey, meta, who } = queue[i];
    for (const [name, kind] of edges(meta)) {
      const wantKey = resolveFrom((key) => Object.hasOwn(lock.packages, key), lockKey, name);
      const haveKey = resolveFrom((key) => installed.has(key), installedKey, name);
      if (wantKey === null) {
        // An optional peer nobody provides has no entry. If the image has it
        // all the same, no edge reaches it and it is reported below.
        if (kind !== "optionalPeer") {
          report(`entry ${name}`, `bun.lock has no entry for ${name}, needed by ${who}`);
        }
        continue;
      }
      const want = lockEntry(lock.packages, wantKey);
      if (haveKey === null) {
        const forHere = admits(want.meta.os, platform.os) && admits(want.meta.cpu, platform.cpu);
        if (kind === "required" || (kind === "optional" && forHere)) {
          report(`missing ${want.spec}`, `missing: ${want.spec}, needed by ${who}, is not installed`);
        }
        continue;
      }
      reached.add(haveKey);
      const have = installed.get(haveKey);
      if (have !== want.spec) {
        report(
          `differs ${haveKey} ${want.spec}`,
          `differs: ${haveKey}: bun.lock ${want.spec}, installed ${have}`,
        );
      }
      const pair = `${wantKey} ${haveKey}`;
      if (visited.has(pair)) continue;
      visited.add(pair);
      queue.push({ lockKey: wantKey, installedKey: haveKey, meta: want.meta, who: want.spec });
    }
  }
  const locked = new Set(Object.values(lock.packages).map((entry) => entry?.[0]));
  for (const [key, have] of installed) {
    if (reached.has(key)) continue;
    const why = locked.has(have) ? "no production dependency in bun.lock leads to it" : "not in bun.lock";
    report(`unexpected ${key}`, `unexpected: ${key}: ${have} is installed, ${why}`);
  }
  return [...problems.values()];
}

/**
 * @param {string} appDir a copy of the image's /app
 * @param {Buffer} lockBytes the lockfile the image must match
 * @param {{ os: string, cpu: string }} platform
 * @returns {{ packages: number, problems: string[] }}
 */
export function checkAppDir(appDir, lockBytes, platform) {
  const lock = parseLockfile(lockBytes.toString("utf8"));
  const installed = readInstalled(appDir);
  const problems = compareInstall(lock, installed, platform);
  for (const path of otherNodeModules(appDir, installed)) {
    problems.push(`unexpected: ${path}: a node_modules outside the installed tree, compared with nothing`);
  }
  const copy = join(appDir, "bun.lock");
  if (statIfPresent(copy) === null) {
    problems.push("the image has no /app/bun.lock: its dependencies were not installed from the lockfile");
  } else {
    refuseLink(copy);
    if (!readFileSync(copy).equals(lockBytes)) {
      problems.push("the image's /app/bun.lock is not the lockfile it is compared with");
    }
  }
  return { packages: installed.size, problems };
}
