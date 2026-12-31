// First, before server/app.mjs: it decides which dist the app serves.
import "./helpers/client-dist-fixture.mjs";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { app } from "../server/app.mjs";
import { FLAG_GATED_SPA_PATHS, STATIC_SPA_PATHS } from "../client/src/seo/spaRoutes.mjs";

// Zero mandatory model calls (issue #714): nothing that Academy itself runs to
// serve a learner asks a model for anything. Checked on four surfaces:
//
//   1. dependencies: no inference SDK in either manifest or lockfile;
//   2. the server process: no door to the network outside the listed
//      exceptions (sign-in providers, CIMD metadata documents, the database);
//   3. the web client: every fetch stays on this origin, and the page's CSP
//      connect-src is pinned, so a browser cannot be pointed at a model
//      endpoint unnoticed;
//   4. the MCP views: no network access, no request for a model turn and empty
//      CSP allowlists.
//
// Scope: the code of the server process, the web client and the views. Not
// checked: content authoring in CI (.github/ and the scripts it runs), the
// operator script scripts/oauth-client.mjs, the inside of the reviewed
// dependencies, the entry document client/index.html and the page-view counter
// it loads, a model built into a browser, and what a host's own model does
// with a tool result, which Academy cannot see.
//
// The scans read code as written. What they do not find:
//
//   - a member read by a computed name on anything but a global object
//     (`client[name](url)`), and a method name of a view put together from
//     parts that do not start with a method namespace;
//   - code made at run time by other means than eval and Function: reflective
//     access (`.constructor`, Reflect), a timer given a string, a script
//     element built through the DOM;
//   - a global object reached through something else than `globalThis`,
//     `global`, `window` or `self` (`this`, a bare `parent` or `top`,
//     `document.defaultView`, a frame's `contentWindow`);
//   - the expressions of a Vue template, which see only what the script block
//     of the component exposes;
//   - in a view, what the markup loads (an image, a link, a form) and a message
//     to the host that names no method;
//   - inside a file with a listed exception, what the file does with a door:
//     the doors are counted there, and the files that import it are pinned,
//     but a second request through the same import, or through what the file
//     exports to a reviewed importer, is reviewed by hand.
//
// The browser side therefore also pins the CSP: the page connects to nothing
// outside connect-src, and a view declares no origin at all.
//
// When a check fails on a change that calls no model, extend the list the
// message names (a new package, a new import), or write the target of the new
// request as a literal or a top-level constant, in the same change, so that a
// reviewer sees it.
//
// Every rule has a "red" test that breaks it on a fixture, so a checker that
// stops seeing a violation fails here instead of passing quietly.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (file) => readFileSync(join(ROOT, file), "utf8");

/** Repo-relative paths of every file under `dir`. */
function listFiles(dir) {
  const files = [];
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) files.push(...listFiles(path));
    else files.push(path);
  }
  return files.sort();
}

/** Each fixture must be reported, and for the stated reason (a pattern, or a part of the message). */
function assertReported(problems, reason, label) {
  const matches = (p) => (typeof reason === "string" ? p.includes(reason) : reason.test(p));
  assert.ok(
    problems.some(matches),
    `${label}: expected a problem matching ${reason}, got ${JSON.stringify(problems)}`,
  );
}

// ---------------------------------------------------------------------------
// 1. Dependencies

/**
 * Name fragments of inference SDKs, model runtimes and agent frameworks. Such a
 * list is never complete, which is why the direct dependency names are pinned
 * too: a new name fails until someone has looked at it.
 */
const INFERENCE_NAME_PARTS = [
  "openai",
  "anthropic",
  "generative-ai",
  "genai",
  "vertexai",
  "aiplatform",
  "bedrock",
  "mistralai",
  "cohere-ai",
  "groq-sdk",
  "llama",
  "langchain",
  "huggingface",
  "transformers",
  "together-ai",
  "web-llm",
  "onnxruntime",
  "tensorflow",
  "ai-sdk",
  "ai-inference",
];
/** Whole names that are too short, or too common a word, to match as a fragment. */
const INFERENCE_NAMES = ["ai", "replicate"];

function isInferencePackage(name) {
  const lower = String(name).toLowerCase();
  return INFERENCE_NAMES.includes(lower) || INFERENCE_NAME_PARTS.some((part) => lower.includes(part));
}

/** The reviewed direct dependencies, by name. Versions are free to move. */
const DIRECT = {
  "package.json": {
    dependencies: [
      "@better-auth/cimd",
      "@better-auth/oauth-provider",
      "@hono/node-server",
      "@modelcontextprotocol/sdk",
      "@modelcontextprotocol/server",
      "ajv",
      "ajv-formats",
      "better-auth",
      "hono",
      "jose",
      // RFC 9110 Accept negotiation for the Markdown copies (server/markdown-pages.mjs); pure, no I/O.
      "negotiator",
      "node-pg-migrate",
      "pg",
      "yaml",
      "zod",
    ],
    devDependencies: [
      "@eslint/js",
      "@modelcontextprotocol/client",
      "@playwright/test",
      "@types/bun",
      "@types/node",
      "@types/pg",
      "eslint",
      "eslint-plugin-vue",
      "globals",
      "prettier",
      "typescript",
      "typescript-eslint",
    ],
  },
  "client/package.json": {
    dependencies: ["@mctlhq/ui", "better-auth", "vue", "vue-router"],
    devDependencies: [
      "@testing-library/jest-dom",
      "@types/node",
      "@vitejs/plugin-vue",
      "@vue/test-utils",
      "jsdom",
      "typescript",
      "vite",
      "vitest",
      "vue-tsc",
      "yaml",
    ],
  },
};
const LOCKFILES = { "package.json": "bun.lock", "client/package.json": "client/bun.lock" };
const SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const OVERRIDE_SECTIONS = ["overrides", "resolutions"];
/** `npm:other@1`, a git URL, a tarball or a path installs something the name does not say. */
const OTHER_SOURCE = /[:/]/;

/** @returns {string[]} what is wrong with one manifest; empty when nothing is */
function manifestProblems(label, manifest, reviewed) {
  const problems = [];
  for (const section of SECTIONS) {
    const entries = Object.entries(manifest?.[section] ?? {});
    const expected = reviewed[section] ?? [];
    for (const [name, range] of entries) {
      if (isInferencePackage(name)) problems.push(`${label} ${section}: ${name} is an inference SDK`);
      if (!expected.includes(name)) {
        problems.push(`${label} ${section}: ${name} is not a reviewed direct dependency (see DIRECT)`);
      }
      if (typeof range !== "string" || OTHER_SOURCE.test(range)) {
        problems.push(`${label} ${section}: ${name} is not a registry version (${JSON.stringify(range)})`);
      }
    }
    for (const name of expected) {
      if (!entries.some(([present]) => present === name)) {
        problems.push(`${label} ${section}: ${name} is listed as reviewed but is not a dependency any more`);
      }
    }
  }
  // An override replaces what a name installs, wherever it is depended on.
  for (const section of OVERRIDE_SECTIONS) {
    for (const [name, range] of Object.entries(manifest?.[section] ?? {})) {
      if (typeof range !== "string" || OTHER_SOURCE.test(range)) {
        problems.push(`${label} ${section}: ${name} is not a registry version (${JSON.stringify(range)})`);
      }
    }
  }
  return problems;
}

/** bun.lock is JSON with trailing commas. Throws on anything else. */
function parseLockfile(text) {
  let json = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      json += text.slice(i, end + 1);
      i = end;
    } else if (ch === ",") {
      let next = i + 1;
      while (/\s/.test(text[next] ?? "")) next++;
      if (text[next] !== "}" && text[next] !== "]") json += ch;
    } else {
      json += ch;
    }
  }
  return JSON.parse(json);
}

/** @returns {string[]} what is wrong with one lockfile, read against its manifest */
function lockfileProblems(label, text, manifest) {
  let lock;
  try {
    lock = parseLockfile(text);
  } catch (err) {
    return [`${label}: cannot be parsed (${err.message})`];
  }
  const workspaces = Object.keys(lock?.workspaces ?? {});
  if (workspaces.length !== 1 || workspaces[0] !== "") {
    return [`${label}: expected the one root workspace, found ${JSON.stringify(workspaces)}`];
  }
  const problems = [];
  for (const section of SECTIONS) {
    const locked = Object.keys(lock.workspaces[""]?.[section] ?? {});
    const declared = Object.keys(manifest?.[section] ?? {});
    const unlocked = declared.filter((name) => !locked.includes(name));
    const undeclared = locked.filter((name) => !declared.includes(name));
    if (unlocked.length > 0 || undeclared.length > 0) {
      const lists = `not locked: ${unlocked.join(", ") || "none"}; not declared: ${undeclared.join(", ") || "none"}`;
      problems.push(`${label} ${section}: differs from the manifest (${lists})`);
    }
  }
  const packages = Object.entries(lock.packages ?? {});
  if (packages.length === 0) problems.push(`${label}: no resolved package found`);
  for (const [path, entry] of packages) {
    const resolved = Array.isArray(entry) ? entry[0] : undefined;
    const at = typeof resolved === "string" ? resolved.indexOf("@", 1) : -1;
    if (at < 1) {
      problems.push(`${label}: cannot read what is installed at ${path}`);
      continue;
    }
    // The resolved name, not the path: an alias installs it under another one.
    const name = resolved.slice(0, at);
    if (isInferencePackage(name)) problems.push(`${label}: ${name} is an inference SDK (at ${path})`);
  }
  return problems;
}

describe("dependencies", () => {
  for (const [manifestFile, lockFile] of Object.entries(LOCKFILES)) {
    test(`${manifestFile} names only reviewed packages and no inference SDK`, () => {
      assert.deepEqual(
        manifestProblems(manifestFile, JSON.parse(read(manifestFile)), DIRECT[manifestFile]),
        [],
      );
    });

    test(`${lockFile} resolves the manifest's dependencies and no inference SDK`, () => {
      assert.deepEqual(lockfileProblems(lockFile, read(lockFile), JSON.parse(read(manifestFile))), []);
    });
  }

  test("red: the names of the common inference SDKs", () => {
    // One published name per entry of the lists above, so that an entry that
    // stops matching is noticed.
    for (const name of [
      "openai",
      "@anthropic-ai/sdk",
      "@google/generative-ai",
      "@google/genai",
      "@google-cloud/vertexai",
      "@google-cloud/aiplatform",
      "@aws-sdk/client-bedrock-runtime",
      "@mistralai/mistralai",
      "cohere-ai",
      "groq-sdk",
      "ollama",
      "@langchain/core",
      "@huggingface/inference",
      "@xenova/transformers",
      "together-ai",
      "@mlc-ai/web-llm",
      "onnxruntime-node",
      "@tensorflow/tfjs",
      "@ai-sdk/provider",
      "@azure-rest/ai-inference",
      "ai",
      "Replicate",
    ]) {
      assert.ok(isInferencePackage(name), `${name} is not recognised`);
    }
    for (const name of ["chai", "retail", "replicate-fixture", "hono"]) {
      assert.ok(!isInferencePackage(name), `${name} is taken for an inference SDK`);
    }
  });

  test("red: an inference SDK or an unreviewed name in a manifest", () => {
    const reviewed = { dependencies: ["fixture-a", "fixture-b"], devDependencies: ["fixture-tool"] };
    const manifest = {
      dependencies: { "fixture-a": "^1.2.3", "fixture-b": "2.0.0" },
      devDependencies: { "fixture-tool": "^3" },
    };
    const check = (change) => {
      const copy = structuredClone(manifest);
      change(copy);
      return manifestProblems("fixture", copy, reviewed);
    };
    assert.deepEqual(
      check(() => {}),
      [],
    );
    assertReported(
      check((m) => (m.dependencies["@fixture/openai-client"] = "^1.0.0")),
      /dependencies: @fixture\/openai-client is an inference SDK/,
      "sdk",
    );
    assertReported(
      check((m) => (m.devDependencies.ai = "^4.0.0")),
      /devDependencies: ai is an inference SDK/,
      "short name, dev section",
    );
    assertReported(
      check((m) => (m.dependencies["fixture-unknown"] = "^1.0.0")),
      /dependencies: fixture-unknown is not a reviewed direct dependency/,
      "new name",
    );
    for (const section of ["optionalDependencies", "peerDependencies"]) {
      assertReported(
        check((m) => (m[section] = { "fixture-extra": "^1.0.0" })),
        `${section}: fixture-extra is not a reviewed direct dependency`,
        `new section ${section}`,
      );
    }
    for (const source of ["npm:fixture-other@^1.0.0", "fixture/other", "../other", null]) {
      assertReported(
        check((m) => (m.dependencies["fixture-a"] = source)),
        /dependencies: fixture-a is not a registry version/,
        `another package under a reviewed name: ${source}`,
      );
    }
    assertReported(
      check((m) => delete m.dependencies["fixture-a"]),
      /dependencies: fixture-a is listed as reviewed but is not a dependency any more/,
      "stale pin",
    );
    assert.deepEqual(
      check((m) => (m.overrides = { "fixture-deep": "^7.1.0" })),
      [],
    );
    for (const section of ["overrides", "resolutions"]) {
      for (const source of ["npm:fixture-other@^1.0.0", { "fixture-b": "^1.0.0" }]) {
        assertReported(
          check((m) => (m[section] = { "fixture-a": source })),
          `fixture ${section}: fixture-a is not a registry version`,
          `${section} replaces what a name installs`,
        );
      }
    }
  });

  test("a lockfile is read as JSON that allows trailing commas, strings untouched", () => {
    assert.deepEqual(parseLockfile('{ "a": [1, 2,\n ], "b": { "c": ",]", "d": "\\",}", }, }'), {
      a: [1, 2],
      b: { c: ",]", d: '",}' },
    });
    assert.throws(() => parseLockfile('{ "a": 1 "b": 2 }'), SyntaxError);
  });

  test("red: an inference SDK in a lockfile, or a lockfile that cannot be read", () => {
    const manifest = { dependencies: { "fixture-a": "^1.2.3" } };
    // The shape of bun.lock, trailing commas included.
    const lock = [
      "{",
      '  "lockfileVersion": 1,',
      '  "workspaces": {',
      '    "": {',
      '      "name": "fixture",',
      '      "dependencies": {',
      '        "fixture-a": "^1.2.3",',
      "      },",
      "    },",
      "  },",
      '  "packages": {',
      '    "fixture-a": ["fixture-a@1.2.3", "", { "dependencies": { "@fixture/b": "^2.0.0" } }, "sha512-fixture"],',
      "",
      '    "fixture-a/@fixture/b": ["@fixture/b@2.0.0", "", {}, "sha512-fixture"],',
      "  }",
      "}",
      "",
    ].join("\n");
    const check = (text) => lockfileProblems("fixture", text, manifest);
    const edited = (find, replacement) => {
      assert.ok(lock.includes(find), `the fixture anchor ${JSON.stringify(find)} is gone`);
      return lock.replace(find, replacement);
    };
    const resolved = (entry) => edited('  "packages": {\n', `  "packages": {\n    ${entry},\n\n`);
    assert.deepEqual(check(lock), []);

    assertReported(
      check(
        resolved('"x/@fixture/openai-client": ["@fixture/openai-client@1.0.0", "", {}, "sha512-fixture"]'),
      ),
      /@fixture\/openai-client is an inference SDK \(at x\/@fixture\/openai-client\)/,
      "transitive",
    );
    assertReported(
      check(resolved('"fixture-alias": ["ai@4.0.0", "", {}, "sha512-fixture"]')),
      /: ai is an inference SDK \(at fixture-alias\)/,
      "installed under another name",
    );
    assertReported(
      check(
        edited('"fixture-a": "^1.2.3",\n', '"fixture-a": "^1.2.3",\n        "fixture-direct": "^1.0.0",\n'),
      ),
      /dependencies: differs from the manifest \(not locked: none; not declared: fixture-direct\)/,
      "direct, not in the manifest",
    );
    assertReported(
      lockfileProblems("fixture", lock, { dependencies: { "fixture-a": "^1.2.3", "fixture-new": "^1.0.0" } }),
      /dependencies: differs from the manifest \(not locked: fixture-new; not declared: none\)/,
      "declared, not locked",
    );
    for (const section of ["devDependencies", "optionalDependencies", "peerDependencies"]) {
      assertReported(
        lockfileProblems("fixture", lock, { ...manifest, [section]: { "fixture-extra": "^1.0.0" } }),
        `fixture ${section}: differs from the manifest (not locked: fixture-extra; not declared: none)`,
        `declared in ${section}, not locked`,
      );
    }
    assertReported(check(lock.slice(0, lock.length / 2)), /cannot be parsed/, "truncated");
    assertReported(
      check(edited('"": {', '"packages/other": {')),
      /expected the one root workspace/,
      "another workspace",
    );
    assertReported(
      check(edited('"": {', '"": {}, "packages/other": {')),
      /expected the one root workspace/,
      "a second workspace",
    );
    assertReported(
      check(lock.slice(0, lock.indexOf('  "packages"')) + '  "packages": {}\n}\n'),
      /no resolved package found/,
      "empty packages",
    );
    for (const entry of ['{ "name": "fixture-odd" }', "[]", '["@1.0.0"]', '["fixture-odd"]', "[1]"]) {
      assertReported(
        check(resolved(`"fixture-odd": ${entry}`)),
        /cannot read what is installed at fixture-odd/,
        `unknown entry shape ${entry}`,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Reading code. A real parser, so that a comment, a string or a regular
// expression can neither hide a call nor fake one.

/** Throws when the text does not parse: a file that did not parse was not checked. */
function parseCode(label, text, kind) {
  const source = ts.createSourceFile(label, text, ts.ScriptTarget.Latest, true, kind);
  // Not in the public typings, hence the guard: without it a syntax error
  // would pass as an empty file.
  const diagnostics = /** @type {any} */ (source).parseDiagnostics;
  if (!Array.isArray(diagnostics)) throw new Error("TypeScript no longer exposes parse diagnostics");
  if (diagnostics.length > 0) {
    const first = ts.flattenDiagnosticMessageText(diagnostics[0].messageText, " ");
    throw new Error(`${label}: does not parse (${first})`);
  }
  return source;
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

const lineOf = (source, node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

/** True where an identifier names a member (`x.name`, `{ name: 1 }`), not a variable. */
function isMemberName(id) {
  const parent = id.parent;
  if (ts.isPropertyAccessExpression(parent) || ts.isQualifiedName(parent)) {
    return (ts.isQualifiedName(parent) ? parent.right : parent.name) === id;
  }
  if (ts.isBindingElement(parent) || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) {
    return parent.propertyName === id;
  }
  return (
    (ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumMember(parent)) &&
    parent.name === id
  );
}

/** True inside a TypeScript type (`typeof fetch` as a parameter type is not a use). */
function inTypePosition(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isExpressionWithTypeArguments(parent)) {
      // `class A extends B`: B is a value there, and a type everywhere else.
      const clause = parent.parent;
      const isBaseClass =
        ts.isHeritageClause(clause) &&
        clause.token === ts.SyntaxKind.ExtendsKeyword &&
        ts.isClassLike(clause.parent);
      return !isBaseClass;
    }
    if (ts.isTypeNode(parent) || ts.isTypeAliasDeclaration(parent) || ts.isInterfaceDeclaration(parent)) {
      return true;
    }
  }
  return false;
}

/**
 * The member a node reads: `x.name`, `x["name"]`, or `{ name }` taken out of an
 * object by destructuring. Undefined for anything else.
 */
function memberRead(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) {
    return ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined;
  }
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
    const key = node.propertyName ?? node.name;
    return ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : undefined;
  }
  return undefined;
}

/** The names of the global object, in whichever runtime the code runs. */
const GLOBAL_OBJECTS = new Set(["globalThis", "global", "window", "self"]);
/** Members of a global object that are a global object again (`window.self`, a view's `window.parent`). */
const GLOBAL_OBJECT_MEMBERS = new Set([...GLOBAL_OBJECTS, "top", "parent", "frames"]);
const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

/** True for `globalThis`, `window` and the like, and for a global object read off one (`window.self`). */
function isGlobalObject(node) {
  if (ts.isIdentifier(node)) {
    // `declare global { ... }` is a TypeScript block, not the object.
    const declared = ts.isModuleDeclaration(node.parent) && node.parent.name === node;
    return GLOBAL_OBJECTS.has(node.text) && !declared && !isMemberName(node) && !inTypePosition(node);
  }
  if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return false;
  const member = memberRead(node);
  return member !== undefined && GLOBAL_OBJECT_MEMBERS.has(member) && isGlobalObject(node.expression);
}

/**
 * Where the code uses one of the global `names`: bare (`fetch(...)`,
 * `= fetch`, `{ fetch }`) or through a global object (`globalThis.fetch`,
 * `window["fetch"]`, `window.self.fetch`). A member of anything else
 * (`app.fetch`) is not the global.
 *
 * @returns {{ name: string, node: any }[]} `node` is the expression that denotes the global
 */
function globalUses(source, names) {
  const uses = [];
  walk(source, (node) => {
    if (ts.isIdentifier(node)) {
      if (names.has(node.text) && !isMemberName(node) && !inTypePosition(node)) {
        uses.push({ name: node.text, node });
      }
      return;
    }
    const viaGlobal =
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      isGlobalObject(node.expression);
    if (!viaGlobal) return;
    const member = memberRead(node);
    if (member !== undefined && names.has(member)) uses.push({ name: member, node });
  });
  return uses;
}

/**
 * Where a global object is used in a way `globalUses` cannot follow: handed
 * on, kept under another name, taken apart, or read by a computed name. A
 * global taken that way (`const { fetch: send } = globalThis`) would be used
 * unseen, so each of these is a problem. Followed are `<object>.<name>`,
 * `<object>["name"]`, `typeof <object>` and a comparison.
 *
 * @returns {string[]} one problem per use, each starting with `at(node)`
 */
function globalObjectProblems(source, at) {
  const problems = [];
  walk(source, (node) => {
    if (!isGlobalObject(node)) return;
    const parent = node.parent;
    const read =
      (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
      parent.expression === node &&
      memberRead(parent) !== undefined;
    const compared = ts.isBinaryExpression(parent) && COMPARISONS.has(parent.operatorToken.kind);
    if (read || compared || ts.isTypeOfExpression(parent)) return;
    const name = node.getText(source);
    problems.push(
      `${at(node)}: the global object ${name} is used in a way this check cannot follow (it reads ${name}.<name> only)`,
    );
  });
  return problems;
}

/** Globals that turn text into code, which no scan here would read. */
const CODE_FROM_TEXT = new Set(["eval", "Function"]);

/** @returns {string[]} one problem per use of eval or Function, each starting with `at(node)` */
function codeFromTextProblems(source, at) {
  return globalUses(source, CODE_FROM_TEXT).map(
    ({ name, node }) => `${at(node)}: ${name} runs code made from text, which this check does not read`,
  );
}

/**
 * Every module a file names: `import ... from`, `export ... from` and
 * `import()`. `specifier` is null when it is computed.
 *
 * @returns {{ specifier: string | null, node: any }[]}
 */
function moduleSpecifiers(source) {
  const found = [];
  walk(source, (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      const spec = node.moduleSpecifier;
      found.push({ specifier: ts.isStringLiteralLike(spec) ? spec.text : null, node });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [spec] = node.arguments;
      found.push({ specifier: spec && ts.isStringLiteralLike(spec) ? spec.text : null, node });
    }
  });
  return found;
}

/**
 * One script block: start tag, body, end tag. An HTML parser also ends the
 * block at `</script >` or `</script foo>`, so everything up to ">" is the end tag.
 */
const SCRIPT_BLOCK = /(<script\b[^>]*>)([\s\S]*?)(<\/script(?=[\s/>])[^>]*>)/gi;

/** Markup without the bodies of its script blocks, which the parser reads instead. */
const markupOf = (text) => text.replace(SCRIPT_BLOCK, "$1$3");

/**
 * The attributes of every start tag, split as an HTML parser splits them: a
 * slash or a closing quote separates two attributes as well as a space does,
 * and a quoted value may contain ">".
 *
 * @returns {{ tag: string, name: string, valued: boolean }[]}
 */
function tagAttributes(markup) {
  const found = [];
  const opening = /<([a-z][^\s/>]*)/gi;
  const attribute = /[\s/]*([^\s/>][^\s/>=]*)(\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*))?/y;
  for (let tag = opening.exec(markup); tag; tag = opening.exec(markup)) {
    attribute.lastIndex = opening.lastIndex;
    for (let next = attribute.exec(markup); next; next = attribute.exec(markup)) {
      found.push({ tag: tag[1].toLowerCase(), name: next[1].toLowerCase(), valued: next[2] !== undefined });
      opening.lastIndex = attribute.lastIndex;
    }
  }
  return found;
}

/** The attributes that make a script element run a file instead of its body (HTML and SVG). */
const SCRIPT_SOURCES = new Set(["src", "href", "xlink:href"]);
const loadsScript = (attributes) => attributes.some((a) => a.tag === "script" && SCRIPT_SOURCES.has(a.name));

/**
 * The <script> blocks of a Vue component or an HTML view, with everything else
 * blanked so that line numbers survive. `blocks` counts what was extracted.
 */
function inlineScripts(text) {
  let code = "";
  let last = 0;
  let blocks = 0;
  for (const match of text.matchAll(SCRIPT_BLOCK)) {
    const start = match.index + match[1].length;
    const end = start + match[2].length;
    code += text.slice(last, start).replace(/[^\n]/g, " ") + text.slice(start, end);
    last = end;
    blocks += 1;
  }
  return { code: code + text.slice(last).replace(/[^\n]/g, " "), blocks };
}

/** @returns {string[]} a problem when a script tag has no block that was extracted, so its code went unread */
function unreadScriptProblems(file, text, blocks) {
  const opened = text.match(/<script\b/gi)?.length ?? 0;
  return blocks === opened ? [] : [`${file}: ${opened} script tags, of which ${blocks} could be read`];
}

/** What Node, Bun or the bundler would run. Everything else is data. */
const CODE_KIND = /\.(js|mjs|cjs|ts|mts|cts|jsx|tsx|vue|html|wasm|node)$/;

/** Code that `isChecked` does not cover: it would run, and nothing here read it. */
function uncheckedCode(files, isChecked) {
  return files
    .filter((file) => CODE_KIND.test(file) && !isChecked(file))
    .map((file) => `${file}: code of a kind this check does not read`);
}

// ---------------------------------------------------------------------------
// 2. The server process

/** Modules with no door to the network. Exact specifiers: `hono/client` is not `hono`. */
const SERVER_LOCAL_IMPORTS = new Set([
  "node:async_hooks",
  "node:crypto",
  "node:fs",
  "node:fs/promises",
  "node:path",
  "node:url",
  "@hono/node-server",
  "@hono/node-server/serve-static",
  "@modelcontextprotocol/sdk/server/mcp.js",
  "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js",
  "@modelcontextprotocol/server",
  "better-auth/api",
  "hono",
  "hono/bun",
  "hono/http-exception",
  "negotiator",
  "yaml",
  "zod",
]);

/** Modules that can open a connection. Each use is one of the listed exceptions below. */
const SERVER_OUTBOUND_IMPORTS = new Set([
  "@better-auth/cimd",
  "@better-auth/cimd/node",
  "@better-auth/oauth-provider",
  "better-auth",
  "better-auth/plugins",
  "jose",
  "node-pg-migrate",
  "pg",
]);

/** Globals that open a connection. */
const NETWORK_GLOBALS = new Set(["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "WebTransport"]);

/**
 * The listed exceptions: every door to the network in the server process, by
 * file, with the number of places that name it (an import, or a use of the
 * global). They are the sign-in providers, the CIMD metadata documents and the
 * database; none of them reaches a model. The table is exact in both
 * directions: a door that is not listed fails, one more use of a listed door
 * fails until it is counted here, and so does an entry that is no longer used.
 */
const SERVER_OUTBOUND = {
  // Sign-in: better-auth talks to the configured providers (GitHub, Google,
  // ZITADEL) while a learner signs in, loads a trusted client's CIMD document
  // through the plugin below, and keeps sessions and grants in PostgreSQL.
  "server/auth.mjs": {
    "@better-auth/cimd": 1,
    "@better-auth/oauth-provider": 1,
    "better-auth": 1,
    "better-auth/plugins": 1,
    pg: 1,
  },
  // Sign-in with ZITADEL: discovery, JWKS and userinfo of the configured
  // issuer, all through the one `fetch` that createZitadelUserInfo takes.
  "server/zitadel.mjs": { fetch: 1, jose: 1 },
  // CIMD: the metadata document of a trusted client (docs/mcp-cimd.md).
  "server/academy/cimd.mjs": { "@better-auth/cimd/node": 1 },
  // The database, and its migrations at boot.
  "server/db.mjs": { "node-pg-migrate": 1, pg: 1 },
};

/**
 * Who imports a file that has an exception. What such a file exports carries
 * its door along (`cimdTransport.fetch` fetches the URL it is given), and the
 * scan does not follow a door through an export, so the importers are pinned
 * instead: a new one fails until someone has looked at what it does with it.
 */
const SERVER_OUTBOUND_IMPORTERS = {
  "server/auth.mjs": [
    "server/app.mjs",
    "server/routes/account.mjs",
    "server/routes/attempts.mjs",
    "server/routes/votes.mjs",
  ],
  "server/zitadel.mjs": ["server/allowlist.mjs", "server/auth.mjs"],
  // pilot-config takes only isTrustedClientIdUrl, a pure check of the URL
  // string; it never reaches cimdTransport.
  "server/academy/cimd.mjs": ["server/academy/pilot-config.mjs", "server/auth.mjs"],
  "server/db.mjs": [
    "server/app.mjs",
    "server/index.mjs",
    "server/routes/attempts.mjs",
    "server/routes/votes.mjs",
  ],
};

/**
 * The documents of the MCP views (section 4), found by name: a new view is
 * checked without being listed. Each is registered by the module next to it.
 */
const VIEWS = listFiles("server").filter((file) => file.endsWith("-widget.html"));
const viewModuleOf = (view) => view.replace(/\.html$/, ".mjs");

// A server comes to serve a resource through `registerResource` of either SDK,
// the older `resource()`, or a request handler set by hand. Section 4 reads
// what the module of a view registers; a resource from anywhere else would be
// served unread.
const HANDLER_MEMBERS = new Set(["setRequestHandler", "setNotificationHandler"]);

/** `Bun.serve` starts the HTTP server; anything else on `Bun` (connect, spawn, sql) is a door. */
const BUN_MEMBERS = new Set(["serve", "version"]);
/** MCP sampling: the server asking the host's model to generate. */
const SAMPLING_MEMBERS = new Set(["createMessage", "createMessageStream", "requestSampling"]);

/**
 * One file of the server process.
 *
 * @param {string} file
 * @param {string} text
 * @param {string[]} [views] the documents of the views; the module next to one may register a resource
 * @returns {{ problems: string[], relative: string[] }} `relative` lists the files it imports by path
 */
function inspectServerCode(file, text, views = VIEWS) {
  let source;
  try {
    source = parseCode(file, text, ts.ScriptKind.JS);
  } catch (err) {
    return { problems: [err.message], relative: [] };
  }
  const problems = [];
  const relative = [];
  const at = (node) => `${file}:${lineOf(source, node)}`;
  /** @type {Map<string, string[]>} door -> every place that names it */
  const doors = new Map();
  const door = (name, node) => doors.set(name, [...(doors.get(name) ?? []), at(node)]);

  for (const { specifier, node } of moduleSpecifiers(source)) {
    if (specifier === null) {
      problems.push(`${at(node)}: an import of a computed module cannot be checked`);
    } else if (specifier.startsWith(".")) {
      relative.push(posix.join(posix.dirname(file), specifier));
    } else if (SERVER_OUTBOUND_IMPORTS.has(specifier)) {
      door(specifier, node);
    } else if (!SERVER_LOCAL_IMPORTS.has(specifier)) {
      problems.push(
        `${at(node)}: ${specifier} is not a reviewed import of the server (see SERVER_LOCAL_IMPORTS)`,
      );
    }
  }
  for (const { name, node } of globalUses(source, NETWORK_GLOBALS)) door(name, node);
  const listed = SERVER_OUTBOUND[file] ?? {};
  for (const [name, places] of doors) {
    if (!Object.hasOwn(listed, name)) {
      problems.push(
        `${places[0]}: ${name} can reach the network and ${file} is not a listed exception for it (see SERVER_OUTBOUND)`,
      );
    } else if (places.length !== listed[name]) {
      problems.push(
        `${places.at(-1)}: ${name} is named in ${places.length} places of ${file}, reviewed: ${listed[name]} (see SERVER_OUTBOUND)`,
      );
    }
  }
  for (const name of Object.keys(listed)) {
    if (!doors.has(name)) problems.push(`${file}: the listed exception ${name} is no longer used; remove it`);
  }
  problems.push(...globalObjectProblems(source, at), ...codeFromTextProblems(source, at));

  for (const { node } of globalUses(source, new Set(["require"]))) {
    problems.push(`${at(node)}: require() loads a module this check does not see`);
  }
  for (const { node } of globalUses(source, new Set(["Bun"]))) {
    const parent = node.parent;
    if (ts.isTypeOfExpression(parent)) continue;
    // Only `Bun.<reviewed member>`; `Bun` handed on or taken apart is not followed.
    const member = parent.expression === node ? memberRead(parent) : undefined;
    if (member === undefined || !BUN_MEMBERS.has(member)) {
      const what = member === undefined ? "Bun" : `Bun.${member}`;
      problems.push(`${at(node)}: ${what} is not a reviewed use of the Bun global`);
    }
  }
  const mayRegister = views.map(viewModuleOf).includes(file);
  walk(source, (node) => {
    const member = memberRead(node);
    if (member === "getBuiltinModule") {
      problems.push(`${at(node)}: getBuiltinModule() loads a module this check does not see`);
    }
    // `import.meta.require` and `module.require`; the bare global is above.
    if (member === "require") problems.push(`${at(node)}: require() loads a module this check does not see`);
    const sampling =
      (member !== undefined && SAMPLING_MEMBERS.has(member)) ||
      ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) && node.text.startsWith("sampling/"));
    if (sampling) problems.push(`${at(node)}: MCP sampling asks the host's model to generate`);
    if (member === "registerResource" && !mayRegister) {
      problems.push(`${at(node)}: registerResource outside the module of a view serves an unread resource`);
    }
    if (ts.isCallExpression(node) && memberRead(node.expression) === "resource") {
      problems.push(`${at(node)}: resource() registers a resource this check does not read`);
    }
    if (member !== undefined && HANDLER_MEMBERS.has(member)) {
      problems.push(`${at(node)}: ${member} sets a handler by hand, and what it serves is not read here`);
    }
  });
  return { problems, relative };
}

/**
 * Checks `files` and everything they import by a relative path, wherever it lives.
 *
 * @param {string[]} files
 * @param {(file: string) => string} [readText]
 * @param {Record<string, string[]>} [importers] the reviewed importers of each file with an exception
 * @returns {{ problems: string[], checked: string[] }}
 */
function serverProblems(files, readText = read, importers = SERVER_OUTBOUND_IMPORTERS) {
  const problems = [];
  const checked = new Set();
  /** @type {Map<string, Set<string>>} file -> the files that import it */
  const importedBy = new Map();
  const queue = [...files];
  while (queue.length > 0) {
    const file = queue.shift();
    if (checked.has(file)) continue;
    checked.add(file);
    let text;
    try {
      text = readText(file);
    } catch {
      problems.push(`${file}: imported, but it cannot be read`);
      continue;
    }
    const found = inspectServerCode(file, text);
    problems.push(...found.problems);
    for (const target of found.relative) {
      importedBy.set(target, (importedBy.get(target) ?? new Set()).add(file));
      if (target.endsWith(".mjs")) queue.push(target);
      else problems.push(`${file}: imports ${target}, which this check does not read as code`);
    }
  }
  for (const [target, reviewed] of Object.entries(importers)) {
    const actual = [...(importedBy.get(target) ?? [])].sort();
    for (const file of actual.filter((f) => !reviewed.includes(f))) {
      problems.push(
        `${file}: imports ${target}, a file with a listed exception, and is not a reviewed importer of it (see SERVER_OUTBOUND_IMPORTERS)`,
      );
    }
    for (const file of reviewed.filter((f) => !actual.includes(f))) {
      problems.push(`${target}: the listed importer ${file} no longer imports it; remove it`);
    }
  }
  return { problems, checked: [...checked].sort() };
}

/** True where the server scan, or the view check of section 4, reads the file. */
function isServerCodeRead(file, views = VIEWS) {
  // A .d.mts only declares types.
  return /(\.mjs|\.d\.mts)$/.test(file) || views.includes(file);
}

describe("the server process", () => {
  // Everything the image's server process can load: its own code, the shared
  // projection, the migrations it runs at boot, and whatever those import.
  const files = [...listFiles("server"), ...listFiles("shared"), ...listFiles("migrations")];

  test("no door to the network outside the listed exceptions", () => {
    assert.deepEqual(uncheckedCode(files, isServerCodeRead), []);
    // A file with an exception and no list of importers would not be pinned.
    assert.deepEqual(Object.keys(SERVER_OUTBOUND_IMPORTERS).sort(), Object.keys(SERVER_OUTBOUND).sort());
    const { problems, checked } = serverProblems(files.filter((f) => f.endsWith(".mjs")));
    assert.deepEqual(problems, []);
    // The scan saw the paths the requirement names, the modules behind the
    // relative imports that leave server/, and every file with an exception.
    for (const file of [
      "server/index.mjs",
      "server/routes/attempts.mjs",
      "server/academy/mcp.mjs",
      "server/academy/mcp-me.mjs",
      "server/academy/progress-tool.mjs",
      "shared/progress.mjs",
      "client/src/seo/mcpGuide.mjs",
      ...Object.keys(SERVER_OUTBOUND),
    ]) {
      assert.ok(checked.includes(file), `${file} was not checked`);
    }
  });

  test("red: a door to the network in a file that is not a listed exception", () => {
    const check = (text, file = "server/routes/fixture.mjs") => inspectServerCode(file, text).problems;
    assert.deepEqual(check('import { Hono } from "hono";\nexport const app = new Hono();\n'), []);

    const call = 'export const ask = () => fetch("https://api.example.test/v1/chat/completions");\n';
    assertReported(check(call), /fixture\.mjs:1: fetch can reach the network/, "fetch call");
    assertReported(
      check("export const send = (deps) => (deps.fetch ?? fetch)(deps.url);\n"),
      /fetch can reach the network/,
      "fetch passed on",
    );
    assertReported(
      check("export const deps = { fetch };\n"),
      /fetch can reach the network/,
      "fetch in an object",
    );
    for (const text of ["export const deps = { send: fetch };", "export class Deps { send = fetch; }"]) {
      assertReported(check(`${text}\n`), /fetch can reach the network/, `fetch kept as a member: ${text}`);
    }
    for (const object of ["globalThis", "global", "window", "self"]) {
      assertReported(
        check(`export const ask = () => ${object}.fetch("https://api.example.test/");\n`),
        /fetch can reach the network/,
        `fetch through ${object}`,
      );
    }
    assertReported(
      check('export const ask = () => globalThis["fetch"]("https://api.example.test/");\n'),
      /fetch can reach the network/,
      "fetch by a quoted name",
    );
    for (const name of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "WebTransport"]) {
      assertReported(
        check(`export const open = (url) => new ${name}(url);\n`),
        `fixture.mjs:1: ${name} can reach the network`,
        name,
      );
    }
    assertReported(
      check('import pg from "pg";\nexport const pool = new pg.Pool();\n'),
      /fixture\.mjs:1: pg can reach the network and server\/routes\/fixture\.mjs is not a listed exception/,
      "outbound module outside its file",
    );
    for (const specifier of ["node:https", "undici", "hono/client", "fixture-sdk"]) {
      assertReported(
        check(`import * as client from "${specifier}";\nexport { client };\n`),
        /is not a reviewed import of the server/,
        specifier,
      );
    }
    assertReported(
      check('export { request } from "node:http";\n'),
      /node:http is not a reviewed import of the server/,
      "re-export",
    );
    assertReported(
      check('export const load = () => import("node:child_process");\n'),
      /node:child_process is not a reviewed import of the server/,
      "dynamic import",
    );
    assertReported(
      check("export const load = (name) => import(name);\n"),
      /an import of a computed module cannot be checked/,
      "computed import",
    );
    assertReported(
      check('export const https = require("node:https");\n'),
      /require\(\) loads a module this check does not see/,
      "require",
    );
    assertReported(
      check('export const https = process.getBuiltinModule("node:https");\n'),
      /getBuiltinModule\(\) loads a module this check does not see/,
      "getBuiltinModule",
    );
    assertReported(
      check('export const open = () => Bun.connect({ hostname: "api.example.test", port: 443 });\n'),
      /Bun\.connect is not a reviewed use of the Bun global/,
      "Bun.connect",
    );
    assertReported(
      check("export const { spawn } = Bun;\n"),
      /Bun is not a reviewed use of the Bun global/,
      "Bun taken apart",
    );
    assertReported(
      check(
        'export const open = () => globalThis.Bun.connect({ hostname: "api.example.test", port: 443 });\n',
      ),
      /Bun\.connect is not a reviewed use of the Bun global/,
      "Bun through a global object",
    );
    assertReported(
      check('export const https = process["getBuiltinModule"]("node:https");\n'),
      /getBuiltinModule\(\) loads a module this check does not see/,
      "getBuiltinModule by a quoted name",
    );
    assertReported(
      check("export const ask = ({ mcpReq: { requestSampling } }) => requestSampling({ messages: [] });\n"),
      /MCP sampling asks the host's model/,
      "sampling taken out of the request context",
    );
    for (const name of ["createMessage", "createMessageStream", "requestSampling"]) {
      assertReported(
        check(`export const ask = (server) => server.server.${name}({ messages: [], maxTokens: 1 });\n`),
        /fixture\.mjs:1: MCP sampling asks the host's model/,
        `sampling call ${name}`,
      );
    }
    assertReported(
      check('export const ask = (extra) => extra.sendRequest({ method: "sampling/createMessage" });\n'),
      /MCP sampling asks the host's model/,
      "sampling by method name",
    );
    assertReported(
      check("export const ask = (extra, kind) => extra.sendRequest({ method: `sampling/${kind}` });\n"),
      /MCP sampling asks the host's model/,
      "sampling by a method name completed at run time",
    );
    assertReported(
      check('export const ask = ({ "requestSampling": run }) => run({ messages: [] });\n'),
      /MCP sampling asks the host's model/,
      "sampling taken out by a quoted name",
    );
    assertReported(
      check('export const https = import.meta.require("node:https");\n'),
      /require\(\) loads a module this check does not see/,
      "require off another object",
    );
    assertReported(check("export const = ;\n"), /does not parse/, "syntax error");
  });

  test("red: a global object handed on, taken apart or renamed, and code made from text", () => {
    const check = (text) => inspectServerCode("server/routes/fixture.mjs", text).problems;
    for (const [label, text, object] of [
      ["fetch taken out under another name", "const { fetch: send } = globalThis;", "globalThis"],
      ["kept under another name", "const g = globalThis;", "globalThis"],
      ["handed on", "run(window);", "window"],
      ["read by a computed name", "export const ask = (name) => globalThis[name]();", "globalThis"],
      ["reached through itself and handed on", "const s = window.self;", "window.self"],
      ["taken apart one level down", "const { openai } = global.parent;", "global.parent"],
      ["assigned", "let g;\ng = self;", "self"],
      ["in an object", "export const deps = { window };", "window"],
      ["default of a destructured member", "export const take = ({ send = window }) => send;", "window"],
    ]) {
      assertReported(check(`${text}\n`), `the global object ${object} is used in a way`, label);
    }
    for (const member of ["globalThis", "global", "window", "self", "top", "parent", "frames"]) {
      assertReported(
        check(`export const ask = () => globalThis.${member}.fetch("https://api.example.test/");\n`),
        /fetch can reach the network/,
        `fetch through globalThis.${member}`,
      );
    }
    assertReported(
      check('export const ask = () => globalThis["self"].fetch("https://api.example.test/");\n'),
      /fetch can reach the network/,
      "a global object read by a quoted name",
    );
    for (const text of ['eval("1");', 'new Function("return 1");', 'globalThis.eval("1");']) {
      assertReported(check(`${text}\n`), /runs code made from text/, text);
    }
    const quiet = [
      "export const up = ({ parent }) => parent;",
      'export const server = typeof window === "undefined";',
      "export const a = (x) => x === window;",
      "export const b = (x) => x !== window.parent;",
      "export const c = (x) => x == self;",
      "export const d = (x) => x != globalThis;",
      'export const e = () => window.location.origin + globalThis["crypto"].randomUUID();',
      "",
    ].join("\n");
    assert.deepEqual(check(quiet), []);
  });

  test("red: a listed door used once more, or a file with a door imported by someone new", () => {
    const zitadel = 'import { jwtVerify } from "jose";\nexport const make = (send = fetch) => send;\n';
    assert.deepEqual(inspectServerCode("server/zitadel.mjs", zitadel).problems, []);
    assert.deepEqual(
      inspectServerCode(
        "server/zitadel.mjs",
        `${zitadel}export const ask = () => fetch("https://api.example.test/");\n`,
      ).problems,
      [
        "server/zitadel.mjs:3: fetch is named in 2 places of server/zitadel.mjs, reviewed: 1 (see SERVER_OUTBOUND)",
      ],
    );

    const tree = {
      "server/fixture/door.mjs": "export const door = 1;\n",
      "server/fixture/known.mjs": 'import { door } from "./door.mjs";\nexport { door };\n',
      "server/fixture/late.mjs": 'export const load = () => import("./door.mjs");\n',
      "server/fixture/relay.mjs": 'export * from "./door.mjs";\n',
    };
    const check = (...reviewed) =>
      serverProblems(Object.keys(tree), (file) => tree[file], {
        "server/fixture/door.mjs": reviewed.map((name) => `server/fixture/${name}.mjs`),
      }).problems;
    assert.deepEqual(check("known", "late", "relay"), []);
    for (const missing of ["known", "late", "relay"]) {
      assertReported(
        check(...["known", "late", "relay"].filter((name) => name !== missing)),
        `server/fixture/${missing}.mjs: imports server/fixture/door.mjs, a file with a listed exception`,
        `${missing} is not a reviewed importer`,
      );
    }
    assertReported(
      check("known", "late", "relay", "gone"),
      "server/fixture/door.mjs: the listed importer server/fixture/gone.mjs no longer imports it",
      "stale importer",
    );
  });

  test("red: a resource registered where the views check does not read it", () => {
    const views = ["server/fixture/card-widget.html"];
    const check = (text, file = "server/fixture/mcp.mjs") => inspectServerCode(file, text, views).problems;
    const registration = 'export const add = (server) => server.registerResource("a", "ui://a", {}, read);\n';
    assert.deepEqual(check(registration, "server/fixture/card-widget.mjs"), []);
    for (const file of ["server/fixture/mcp.mjs", "server/fixture/other-widget.mjs"]) {
      assertReported(
        check(registration, file),
        `${file}:1: registerResource outside the module of a view`,
        file,
      );
    }
    for (const text of [
      'export const add = (server) => server["registerResource"]("a");',
      "export const take = ({ registerResource }) => registerResource;",
    ]) {
      assertReported(check(`${text}\n`), /registerResource outside the module of a view/, text);
    }
    assertReported(
      check('export const add = (server) => server.resource("a", "ui://a", read);\n'),
      /resource\(\) registers a resource this check does not read/,
      "the older registration call",
    );
    for (const member of ["setRequestHandler", "setNotificationHandler"]) {
      assertReported(
        check(`export const add = (server) => server.server.${member}(schema, handler);\n`),
        `${member} sets a handler by hand`,
        member,
      );
    }
    assert.deepEqual(check("export const audience = (params) => params.resource;\n"), []);
  });

  test("red: a listed exception that is no longer used", () => {
    const { problems } = inspectServerCode("server/zitadel.mjs", 'import { jwtVerify } from "jose";\n');
    assert.deepEqual(problems, [
      "server/zitadel.mjs: the listed exception fetch is no longer used; remove it",
    ]);
  });

  test("a comment, a string or a member named like a global is not a use", () => {
    const quiet = [
      "// fetch(url) and new WebSocket(url) are described here, not called",
      "/** @param {{ fetch?: typeof fetch }} deps */",
      'export const note = "fetch() and sampling are not used";',
      "export const pattern = /fetch\\(/;",
      "export const serve = (app, deps) => ({ fetch: app.fetch, other: deps.fetch });",
      'export const runtime = typeof Bun !== "undefined" ? Bun.version : "node";',
      "",
    ].join("\n");
    assert.deepEqual(inspectServerCode("server/routes/fixture.mjs", quiet).problems, []);
  });

  test("red: code reached only through a relative import, or one that cannot be read", () => {
    const tree = {
      "server/fixture/entry.mjs": 'import "../../client/src/fixture/helper.mjs";\nimport "./gone.mjs";\n',
      "client/src/fixture/helper.mjs":
        'import data from "./data.json";\nexport const get = () => fetch(data.url);\n',
    };
    const readTree = (file) => {
      if (!(file in tree)) throw new Error("ENOENT");
      return tree[file];
    };
    const { problems, checked } = serverProblems(["server/fixture/entry.mjs"], readTree, {});
    assertReported(problems, /client\/src\/fixture\/helper\.mjs:2: fetch can reach the network/, "followed");
    assertReported(problems, /server\/fixture\/gone\.mjs: imported, but it cannot be read/, "missing");
    assertReported(
      problems,
      /imports client\/src\/fixture\/data\.json, which this check does not read/,
      "data",
    );
    assert.deepEqual(checked, [
      "client/src/fixture/helper.mjs",
      "server/fixture/entry.mjs",
      "server/fixture/gone.mjs",
    ]);
  });

  test("red: code of a kind the scan does not read", () => {
    const kinds = ["js", "cjs", "ts", "mts", "cts", "jsx", "tsx", "vue", "html", "wasm", "node"];
    const files = [
      "server/fixture/read.mjs",
      ...kinds.map((kind) => `server/fixture/other.${kind}`),
      "server/fixture/data.json",
      "server/fixture/notes.md",
    ];
    assert.deepEqual(
      uncheckedCode(files, (f) => f.endsWith(".mjs")),
      kinds.map((kind) => `server/fixture/other.${kind}: code of a kind this check does not read`),
    );
    assert.deepEqual(uncheckedCode(files, () => false).slice(0, 1), [
      "server/fixture/read.mjs: code of a kind this check does not read",
    ]);
    // A document counts as read only where section 4 takes it up.
    const views = ["server/fixture/card-widget.html"];
    assert.deepEqual(
      uncheckedCode(
        [...views, "server/fixture/read.mjs", "server/fixture/types.d.mts", "shared/fixture-widget.html"],
        (file) => isServerCodeRead(file, views),
      ),
      ["shared/fixture-widget.html: code of a kind this check does not read"],
    );
  });
});

// ---------------------------------------------------------------------------
// 3. The web client

/** What the client imports besides its own files. */
const CLIENT_IMPORTS = new Set([
  "@mctlhq/ui",
  "@mctlhq/ui/style.css",
  "better-auth/vue",
  "vue",
  "vue-router",
]);
/** Besides fetch, which must stay on this origin, the client opens no connection at all. */
const CLIENT_NETWORK_GLOBALS = new Set([
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
  "WebTransport",
  "RTCPeerConnection",
]);
/** `navigator.sendBeacon`, and the fetch wrapper of the better-auth client. */
const CLIENT_NETWORK_MEMBERS = new Set(["sendBeacon", "$fetch"]);
const AUTH_CLIENT = "createAuthClient";
/** Options that would point the better-auth client at another origin, on creation or per call. */
const AUTH_CLIENT_ORIGIN_OPTIONS = new Set(["baseURL", "fetchOptions"]);
/**
 * A path on this origin: "/" and then a plain path character, so that neither
 * "//host", "/\host" nor a tab or newline the URL parser drops can follow.
 */
const SAME_ORIGIN_PATH = /^\/[A-Za-z0-9_.~-]/;

/** Vitest suites and their helpers: not shipped, and not checked. */
function isClientTestFile(file) {
  return (
    /(^|\/)(__tests__|test-utils)(\/|$)/.test(file) ||
    /\.(test|spec)(\.ts)?$/.test(file) ||
    /^client\/src\/test-setup(\.ts)?$/.test(file)
  );
}

/** The declarations of `name` in a file, whatever their kind. */
function declarationsOf(source, name) {
  const found = [];
  walk(source, (node) => {
    if (!ts.isIdentifier(node) || node.text !== name) return;
    const parent = node.parent;
    const declares =
      ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isImportSpecifier(parent) ||
      ts.isImportClause(parent) ||
      ts.isNamespaceImport(parent);
    if (declares && parent.name === node) found.push(parent);
  });
  return found;
}

const isTopLevel = (statement) => ts.isSourceFile(statement.parent);

/**
 * The text a string expression is known to start with: a literal, a template,
 * a top-level constant (also one imported from a sibling module) or a
 * top-level helper that starts with its `return`. `whole` says that nothing
 * computed follows.
 *
 * @param {any} expr
 * @param {{ source: any, file: string, load: (file: string) => any }} ctx
 * @returns {{ text: string, whole: boolean } | null} null when its start is not fixed
 */
function fixedStart(expr, ctx, depth = 0) {
  // A constant defined through itself would never end.
  if (depth > 8) return null;
  if (ts.isStringLiteralLike(expr)) return { text: expr.text, whole: true };
  if (ts.isTemplateExpression(expr)) {
    let text = expr.head.text;
    for (const span of expr.templateSpans) {
      const part = fixedStart(span.expression, ctx, depth + 1);
      if (!part?.whole) return { text: text + (part?.text ?? ""), whole: false };
      text += part.text + span.literal.text;
    }
    return { text, whole: true };
  }
  if (ts.isIdentifier(expr)) return constantStart(expr.text, ctx, depth);
  if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) {
    const declarations = declarationsOf(ctx.source, expr.expression.text);
    const [helper] = declarations;
    if (declarations.length !== 1 || !ts.isFunctionDeclaration(helper) || !isTopLevel(helper)) return null;
    const first = helper.body?.statements[0];
    if (!first || !ts.isReturnStatement(first) || !first.expression) return null;
    const start = fixedStart(first.expression, ctx, depth + 1);
    // A parameter of the helper may be what follows.
    return start && { text: start.text, whole: false };
  }
  return null;
}

/**
 * The fixed start of `name` where it is the one thing of that name in its
 * module and a top-level `const`, or the import of such a constant from a
 * sibling module. One declaration only: a parameter of the same name would
 * shadow it, and a constant of another scope is not the one a call site sees.
 */
function constantStart(name, ctx, depth) {
  const declarations = declarationsOf(ctx.source, name);
  if (declarations.length !== 1) return null;
  const [declaration] = declarations;
  if (ts.isVariableDeclaration(declaration)) {
    const list = declaration.parent;
    const constant =
      ts.isVariableDeclarationList(list) &&
      (list.flags & ts.NodeFlags.Const) !== 0 &&
      ts.isVariableStatement(list.parent) &&
      isTopLevel(list.parent);
    return constant && declaration.initializer ? fixedStart(declaration.initializer, ctx, depth + 1) : null;
  }
  if (ts.isImportSpecifier(declaration)) {
    const from = declaration.parent.parent.parent.moduleSpecifier;
    // A package is not read here, even where a file of that name exists.
    if (!ts.isStringLiteralLike(from) || !from.text.startsWith(".")) return null;
    const file = posix.join(posix.dirname(ctx.file), from.text);
    const source = ctx.load(file);
    if (!source) return null;
    const exported = (declaration.propertyName ?? declaration.name).text;
    return constantStart(exported, { ...ctx, source, file }, depth + 1);
  }
  return null;
}

/**
 * A mention of createAuthClient that is neither its plain import nor a direct
 * call: renamed, handed on or re-exported, its options would not be seen.
 */
function hidesAuthClient(node) {
  if (memberRead(node) === AUTH_CLIENT) return true;
  if (!ts.isIdentifier(node) || node.text !== AUTH_CLIENT) return false;
  const parent = node.parent;
  if (ts.isImportSpecifier(parent)) return parent.name !== node;
  if (ts.isExportSpecifier(parent)) return true;
  if (ts.isCallExpression(parent) && parent.expression === node) return false;
  return !isMemberName(node) && !inTypePosition(node);
}

/** The name an object literal gives a property, or the member a node reads. */
function optionName(node) {
  if (!ts.isPropertyAssignment(node) && !ts.isShorthandPropertyAssignment(node)) return memberRead(node);
  return ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name) ? node.name.text : undefined;
}

/**
 * One file of the web client.
 *
 * @param {string} file
 * @param {string} text
 * @param {(file: string) => string} [readText] reads a sibling module a constant is imported from
 * @returns {{ problems: string[], targets: string[] }} `targets` are the fixed starts of the accepted fetches
 */
function inspectClientCode(file, text, readText = read) {
  const isVue = file.endsWith(".vue");
  const { code, blocks } = isVue ? inlineScripts(text) : { code: text, blocks: 0 };
  const kindOf = (name) => (name.endsWith(".mjs") ? ts.ScriptKind.JS : ts.ScriptKind.TS);
  let source;
  try {
    source = parseCode(file, code, kindOf(file));
  } catch (err) {
    return { problems: [err.message], targets: [] };
  }
  const problems = isVue ? unreadScriptProblems(file, text, blocks) : [];
  const targets = [];
  const at = (node) => `${file}:${lineOf(source, node)}`;
  if (isVue && loadsScript(tagAttributes(markupOf(text)))) {
    problems.push(`${file}: a script block points at a file, which this check does not follow`);
  }
  /** A sibling module, by the path as written or with the extension the bundler would add. */
  const load = (path) => {
    for (const candidate of [path, `${path}.ts`, `${path}.mts`, `${path}.mjs`]) {
      if (!/\.(ts|mts|mjs)$/.test(candidate)) continue;
      try {
        return parseCode(candidate, readText(candidate), kindOf(candidate));
      } catch {
        // Not this spelling, or not readable: the target then stays unknown.
      }
    }
    return null;
  };
  const ctx = { source, file, load };

  const checkTarget = (call, what) => {
    const start = call.arguments[0] ? fixedStart(call.arguments[0], ctx) : null;
    if (start && SAME_ORIGIN_PATH.test(start.text)) targets.push(start.text);
    else {
      const seen = start ? `starts with ${JSON.stringify(start.text)}` : "has no fixed start";
      problems.push(`${at(call)}: ${what} is not known to stay on this origin (its target ${seen})`);
    }
  };
  for (const { node } of globalUses(source, new Set(["fetch"]))) {
    const parent = node.parent;
    if (ts.isCallExpression(parent) && parent.expression === node) {
      checkTarget(parent, "this fetch");
    } else if (ts.isParameter(parent) && parent.initializer === node && ts.isIdentifier(parent.name)) {
      // `fetchImpl = fetch`, a default a test replaces: every use of the
      // parameter has to be a call the same rule accepts.
      const alias = parent.name;
      walk(parent.parent, (inner) => {
        const isUse =
          ts.isIdentifier(inner) &&
          inner.text === alias.text &&
          inner !== alias &&
          !isMemberName(inner) &&
          !inTypePosition(inner);
        if (!isUse) return;
        if (ts.isCallExpression(inner.parent) && inner.parent.expression === inner) {
          checkTarget(inner.parent, `this call of ${alias.text}`);
        } else {
          problems.push(`${at(inner)}: ${alias.text} is fetch, used in a way this check cannot follow`);
        }
      });
    } else {
      problems.push(`${at(node)}: fetch is used in a way this check cannot follow`);
    }
  }
  for (const { name, node } of globalUses(source, CLIENT_NETWORK_GLOBALS)) {
    problems.push(`${at(node)}: ${name} opens a connection, and the client opens none besides fetch`);
  }
  problems.push(...globalObjectProblems(source, at), ...codeFromTextProblems(source, at));
  walk(source, (node) => {
    const member = memberRead(node);
    if (member !== undefined && CLIENT_NETWORK_MEMBERS.has(member)) {
      problems.push(`${at(node)}: ${member} sends a request this check cannot follow`);
    }
    // A destructured `glob` has no object expression, and Vite expands neither.
    if (member === "glob" && node.expression && ts.isMetaProperty(node.expression)) {
      problems.push(`${at(node)}: import.meta.glob bundles files this check does not follow`);
    }
    const option = optionName(node);
    if (option !== undefined && AUTH_CLIENT_ORIGIN_OPTIONS.has(option)) {
      problems.push(`${at(node)}: ${option} can point the sign-in client at another origin`);
    }
    if (hidesAuthClient(node)) {
      problems.push(`${at(node)}: ${AUTH_CLIENT} is used in a way this check cannot follow`);
    }
    const isAuthClient =
      ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === AUTH_CLIENT;
    if (isAuthClient && node.arguments.length > 0) {
      // Without options the client talks to the origin that served the page.
      const [options] = node.arguments;
      const plain =
        ts.isObjectLiteralExpression(options) &&
        options.properties.every(
          (p) =>
            (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
            (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) &&
            !AUTH_CLIENT_ORIGIN_OPTIONS.has(p.name.text),
        );
      if (!plain) problems.push(`${at(node)}: ${AUTH_CLIENT} may be pointed at another origin`);
    }
  });
  for (const { specifier, node } of moduleSpecifiers(source)) {
    if (specifier === null) {
      problems.push(`${at(node)}: an import of a computed module cannot be checked`);
    } else if (specifier.startsWith(".")) {
      const target = posix.join(posix.dirname(file), specifier);
      if (!target.startsWith("client/src/") && !target.startsWith("shared/")) {
        problems.push(`${at(node)}: ${specifier} is outside the client code this check reads`);
      } else if (isClientTestFile(target)) {
        problems.push(`${at(node)}: ${specifier} is a test file, which this check skips`);
      }
    } else if (!CLIENT_IMPORTS.has(specifier)) {
      problems.push(`${at(node)}: ${specifier} is not a reviewed import of the client (see CLIENT_IMPORTS)`);
    }
  }
  return { problems, targets };
}

describe("the web client", () => {
  // shared/ is bundled into the client too; it is held to the stricter server
  // rule above (no fetch at all).
  const files = listFiles("client/src").filter((file) => !isClientTestFile(file));
  const code = files.filter((file) => /\.(ts|mts|mjs|js|vue)$/.test(file));

  test("every fetch stays on this origin and nothing else opens a connection", () => {
    assert.deepEqual(
      uncheckedCode(files, (f) => code.includes(f)),
      [],
    );
    const problems = [];
    const targets = [];
    for (const file of code) {
      const found = inspectClientCode(file, read(file));
      problems.push(...found.problems);
      targets.push(...found.targets);
    }
    assert.deepEqual(problems, []);
    // The scan is not blind: it read the entry point and the root component,
    // and it found call sites to classify.
    assert.ok(code.includes("client/src/main.ts") && code.includes("client/src/App.vue"));
    assert.ok(targets.length > 0, "no fetch call site found");
  });

  test("red: a fetch that leaves this origin, or one that cannot be classified", () => {
    const check = (text, file = "client/src/services/fixture.ts") =>
      inspectClientCode(file, text, () => {
        throw new Error("ENOENT");
      });
    const ok = check(
      [
        'const ENDPOINT = "/api/fixture";',
        "function item(id: string): string {",
        "  return `${ENDPOINT}/${encodeURIComponent(id)}`;",
        "}",
        "export const all = () => fetch(ENDPOINT);",
        "export const one = (id: string) => fetch(item(id), { credentials: 'same-origin' });",
        "export const probe = (fetchImpl: typeof fetch = fetch) => fetchImpl(`/api/fixture/${1}`);",
        "",
      ].join("\n"),
    );
    assert.deepEqual(ok, { problems: [], targets: ["/api/fixture", "/api/fixture/", "/api/fixture/"] });

    const cross = 'export const ask = () => fetch("https://api.example.test/v1/chat/completions");\n';
    assertReported(
      check(cross).problems,
      /fixture\.ts:1: this fetch is not known to stay on this origin \(its target starts with "https:/,
      "absolute URL",
    );
    for (const [label, target] of [
      ["protocol-relative", '"//api.example.test/v1"'],
      ["backslash", '"/\\\\api.example.test/v1"'],
      ["tab the URL parser drops", '"/\\t/api.example.test/v1"'],
      ["template with a free host", "`/${host}api/v1`"],
      ["relative", '"api/fixture"'],
      ["computed", "url"],
      ["URL object", 'new URL("/api/fixture", location.origin)'],
      ["let, not const", "MOVING"],
      ["shadowed constant", "SHADOWED"],
      ["constant shadowed by a destructured parameter", "TAKEN"],
      ["constant of another scope", "INNER"],
      ["constant of a loop", "LOOPED"],
      ["constant defined through itself", "CYCLE"],
      ["helper with a branch", "branching(host)"],
      ["helper that does not start with its return", "late(host)"],
      ["helper of another scope", "nested()"],
      ["imported constant that cannot be read", "IMPORTED"],
    ]) {
      const text = [
        'import { IMPORTED } from "./gone";',
        'let MOVING = "/api/fixture";',
        'const SHADOWED = "/api/fixture";',
        'const TAKEN = "/api/fixture";',
        "const CYCLE: string = `${CYCLE}`;",
        'for (const LOOPED = "/api/fixture"; ; ) break;',
        "function branching(host: string) {",
        '  if (host) return "https://" + host;',
        '  return "/api/fixture";',
        "}",
        "function late(host: string) {",
        '  "/api/fixture";',
        '  return "https://" + host;',
        "}",
        "export function outer() {",
        '  const INNER = "/api/fixture";',
        "  function nested() {",
        '    return "/api/fixture";',
        "  }",
        "  return INNER + nested();",
        "}",
        `export function ask(host: string, url: string, SHADOWED: string, { TAKEN }: any) { return fetch(${target}); }`,
        "",
      ].join("\n");
      assertReported(check(text).problems, /fixture\.ts:22: this fetch is not known to stay/, label);
    }
    assertReported(check("export const ask = () => fetch();\n").problems, /has no fixed start/, "no target");
    assertReported(
      check('export const ask = () => window.fetch("https://api.example.test/");\n').problems,
      /this fetch is not known to stay on this origin/,
      "window.fetch",
    );
    assertReported(
      check("export const ask = (f: typeof fetch = fetch) => f(`https://api.example.test/`);\n").problems,
      /this call of f is not known to stay on this origin/,
      "alias, other origin",
    );
    assertReported(
      check("export const ask = (f: typeof fetch = fetch) => run(f);\n").problems,
      /f is fetch, used in a way this check cannot follow/,
      "alias handed on",
    );
    for (const text of [
      "export const send = fetch;",
      'export const ask = () => run("/api/fixture", fetch);',
      'export const ask = ({ call }: any = fetch) => call("https://api.example.test/");',
    ]) {
      assertReported(check(`${text}\n`).problems, /fetch is used in a way this check cannot follow/, text);
    }
    assertReported(
      check(
        '<script setup lang="ts">\n\nconst ask = () => fetch("https://api.example.test/");\n</script>\n',
        "client/src/views/Fixture.vue",
      ).problems,
      /Fixture\.vue:3: this fetch is not known to stay on this origin/,
      "in a component",
    );
    assertReported(
      check(
        '<script setup lang="ts">\n\nconst ask = () => fetch("https://api.example.test/");\n</script >\n',
        "client/src/views/Fixture.vue",
      ).problems,
      /Fixture\.vue:3: this fetch is not known to stay on this origin/,
      "in a component whose end tag carries a space",
    );
    assertReported(
      check(
        '<script setup lang="ts">\nconst ask = () => fetch("https://api.example.test/");\n',
        "client/src/views/Fixture.vue",
      ).problems,
      /Fixture\.vue: 1 script tags, of which 0 could be read/,
      "in a component whose script never ends",
    );
    assertReported(check("export const = ;\n").problems, /does not parse/, "syntax error");
  });

  test("a constant imported from a sibling module is followed", () => {
    const modules = {
      "client/src/seo/fixture.mjs": 'export const STATUS_PATH = "/api/fixture-status";\n',
      "client/src/seo/elsewhere.mjs": 'export const STATUS_PATH = "https://api.example.test/status";\n',
      "client/src/services/fixture-package.ts": 'export const STATUS_PATH = "/api/fixture-status";\n',
    };
    const check = (from) =>
      inspectClientCode(
        "client/src/services/fixture.ts",
        `import { STATUS_PATH as PATH } from "${from}";\nexport const load = () => fetch(PATH);\n`,
        (file) => {
          if (!(file in modules)) throw new Error("ENOENT");
          return modules[file];
        },
      );
    assert.deepEqual(check("../seo/fixture.mjs"), { problems: [], targets: ["/api/fixture-status"] });
    assertReported(
      check("../seo/elsewhere.mjs").problems,
      /its target starts with "https:\/\/api\.example\.test\/status"/,
      "imported, other origin",
    );
    assert.deepEqual(check("./fixture-package"), { problems: [], targets: ["/api/fixture-status"] });
    assertReported(
      check("fixture-package").problems,
      /this fetch is not known to stay on this origin \(its target has no fixed start\)/,
      "a package, not the file of the same name",
    );
  });

  test("red: another way to open a connection, or an import that was not reviewed", () => {
    const check = (text, file = "client/src/services/fixture.ts") => inspectClientCode(file, text).problems;
    for (const name of ["XMLHttpRequest", "WebSocket", "EventSource", "WebTransport", "RTCPeerConnection"]) {
      assertReported(
        check(`export const open = (url: string) => new ${name}(url);\n`),
        `fixture.ts:1: ${name} opens a connection`,
        name,
      );
    }
    assertReported(
      check("export class Socket extends WebSocket {}\n"),
      /WebSocket opens a connection/,
      "as a base class",
    );
    assertReported(
      check('export const open = () => new window.EventSource("https://api.example.test/sse");\n'),
      /EventSource opens a connection/,
      "through a global object",
    );
    assertReported(
      check('export const ping = () => navigator.sendBeacon("https://api.example.test/", "x");\n'),
      /sendBeacon sends a request this check cannot follow/,
      "beacon",
    );
    assertReported(
      check('export const ask = (client) => client.$fetch("https://api.example.test/");\n'),
      /\$fetch sends a request this check cannot follow/,
      "auth client fetch wrapper",
    );
    assertReported(
      check('export const ask = ({ $fetch }) => $fetch("https://api.example.test/");\n'),
      /\$fetch sends a request this check cannot follow/,
      "auth client fetch wrapper, taken out of the client",
    );
    assertReported(
      check('export const ping = () => navigator["sendBeacon"]("https://api.example.test/", "x");\n'),
      /sendBeacon sends a request this check cannot follow/,
      "beacon by a quoted name",
    );
    for (const options of [
      '{ baseURL: "https://auth.example.test" }',
      "{ fetchOptions: { baseURL } }",
      "{ ...options }",
      "{ [options]: baseURL }",
      "options",
    ]) {
      const text = `import { createAuthClient } from "better-auth/vue";\nexport const make = (options, baseURL) => createAuthClient(${options});\n`;
      assertReported(check(text), /createAuthClient may be pointed at another origin/, options);
    }
    assert.deepEqual(
      check(
        [
          'import { createAuthClient } from "better-auth/vue";',
          "export const client = createAuthClient({ plugins: [] });",
          "export interface Socket extends WebSocket {}",
          "export type Send = (socket: WebSocket, init: RequestInit, f: typeof fetch) => void;",
          "",
        ].join("\n"),
      ),
      [],
    );
    for (const specifier of ["fixture-sdk", "@better-fetch/fetch", "better-auth/client"]) {
      assertReported(
        check(`import * as client from "${specifier}";\nexport { client };\n`),
        /is not a reviewed import of the client/,
        specifier,
      );
    }
    assertReported(
      check('export const load = () => import("fixture-sdk");\n'),
      /fixture-sdk is not a reviewed import of the client/,
      "dynamic import",
    );
    assertReported(
      check("export const load = (name: string) => import(name);\n"),
      /an import of a computed module cannot be checked/,
      "computed import",
    );
    assertReported(
      check('import { relay } from "../../../scripts/fixture.mjs";\nexport { relay };\n'),
      /is outside the client code this check reads/,
      "import that leaves the client",
    );
    for (const specifier of [
      "./__tests__/helper",
      "./helper.test",
      "./helper.spec",
      "../test-utils/stub",
      "../test-setup",
    ]) {
      assertReported(
        check(`import { helper } from "${specifier}";\nexport { helper };\n`),
        /is a test file, which this check skips/,
        specifier,
      );
    }
    assertReported(
      check('export const modules = import.meta.glob("./__tests__/*.ts");\n'),
      /import\.meta\.glob bundles files this check does not follow/,
      "modules picked by a pattern",
    );
    assert.deepEqual(
      check(
        "export const base: string = import.meta.env.BASE_URL;\nexport const take = ({ glob }: any) => glob;\n",
      ),
      [],
    );
    assertReported(
      check(
        '<script setup lang="ts" src="../../../scripts/fixture.mjs"></script>\n',
        "client/src/views/Fixture.vue",
      ),
      /Fixture\.vue: a script block points at a file/,
      "component script from another file",
    );
  });

  test("red: a global object handed on or renamed, and code made from text", () => {
    const check = (text) => inspectClientCode("client/src/services/fixture.ts", text).problems;
    assertReported(
      check("const { fetch: send } = window;\nexport { send };\n"),
      /the global object window is used in a way/,
      "fetch taken out under another name",
    );
    assertReported(
      check("export const g = globalThis;\n"),
      /the global object globalThis is used in a way/,
      "kept under another name",
    );
    assertReported(
      check('export const ask = () => window.self.fetch("https://api.example.test/");\n'),
      /this fetch is not known to stay on this origin/,
      "fetch one level down",
    );
    assertReported(
      check("export const ask = (code: string) => eval(code);\n"),
      /eval runs code made from text/,
      "eval",
    );
    assertReported(
      check('export const make = () => new window.Function("return 1");\n'),
      /Function runs code made from text/,
      "Function",
    );
    assert.deepEqual(
      check(
        [
          "declare global {",
          "  interface Window {",
          "    fixture?: Function;",
          "  }",
          "}",
          "export const path = () => window.location.pathname;",
          "",
        ].join("\n"),
      ),
      [],
    );
  });

  test("red: a sign-in client renamed, or pointed at another origin", () => {
    const check = (text) =>
      inspectClientCode(
        "client/src/services/fixture.ts",
        `import { createAuthClient } from "better-auth/vue";\n${text}\n`,
      ).problems;
    assert.deepEqual(check("export const client = createAuthClient();"), []);
    assert.deepEqual(check("export type Client = ReturnType<typeof createAuthClient>;"), []);
    for (const text of [
      'import { createAuthClient as makeClient } from "better-auth/vue";\nexport const c = makeClient({});',
      "export const make = createAuthClient;",
      'import * as auth from "better-auth/vue";\nexport const c = auth.createAuthClient({});',
      "export const take = ({ createAuthClient: make }) => make({});",
      'export { createAuthClient } from "better-auth/vue";',
      'export { createAuthClient as make } from "better-auth/vue";',
      "export const make = createAuthClient.bind(null);",
      "export const made = run(createAuthClient);",
    ]) {
      assertReported(check(text), /createAuthClient is used in a way this check cannot follow/, text);
    }
    for (const [option, text] of [
      ["fetchOptions", "export const get = (client) => client.getSession({ fetchOptions: {} });"],
      ["baseURL", 'export const go = (c) => c.signIn.social({}, { baseURL: "https://auth.example.test" });'],
      ["baseURL", "export const get = (client, baseURL) => client.getSession(undefined, { baseURL });"],
      ["baseURL", 'export const set = (options) => (options.baseURL = "https://auth.example.test");'],
      ["baseURL", 'export const options = { "baseURL": "https://auth.example.test" };'],
    ]) {
      assertReported(check(text), `${option} can point the sign-in client at another origin`, text);
    }
  });
});

// ---------------------------------------------------------------------------
// 3b. The page's Content-Security-Policy: what a browser lets the client reach

/** Exactly these: this origin, and the self-hosted page-view counter (PRIVACY.md). */
const CONNECT_SRC = ["'self'", "https://stats.mctl.ai"];

/** @returns {string[]} what is wrong with one Content-Security-Policy header value */
function connectSrcProblems(header) {
  if (typeof header !== "string" || header.trim() === "") return ["no Content-Security-Policy header"];
  // Several policies arrive comma-joined, and each would have to be read.
  if (header.includes(",")) return ["more than one policy in the header"];
  const directives = header
    .split(";")
    .map((directive) => directive.trim().split(/\s+/))
    .filter(([name]) => name !== "");
  const connect = directives.filter(([name]) => name.toLowerCase() === "connect-src");
  if (connect.length !== 1) return [`expected one connect-src directive, found ${connect.length}`];
  const sources = connect[0].slice(1);
  return [
    ...sources.filter((s) => !CONNECT_SRC.includes(s)).map((s) => `connect-src allows ${s}`),
    ...CONNECT_SRC.filter((s) => !sources.includes(s)).map((s) => `connect-src no longer lists ${s}`),
  ];
}

describe("the page's connect-src", () => {
  test("is exactly this origin and the page-view counter, on every page", async () => {
    const [course] = JSON.parse(read("client/src/course-catalog.json"));
    assert.equal(typeof course?.id, "string");
    const paths = [
      ...STATIC_SPA_PATHS,
      ...FLAG_GATED_SPA_PATHS,
      `/courses/${course.id}`,
      "/no-such-page",
      "/healthz",
      "/api/mcp-status",
    ];
    for (const path of paths) {
      const res = await app.request(path);
      assert.deepEqual(connectSrcProblems(res.headers.get("content-security-policy")), [], path);
    }
  });

  test("red: one more origin, a missing directive, a second policy", async () => {
    const header = (await app.request("/")).headers.get("content-security-policy");
    // The real header, whatever its connect-src says today, with that directive replaced.
    const directive = /connect-src[^;]*/i;
    assert.match(header, directive);
    const withConnect = (value) => header.replace(directive, value);
    const pinned = `connect-src ${CONNECT_SRC.join(" ")}`;
    assert.deepEqual(connectSrcProblems(withConnect(pinned)), []);
    assert.deepEqual(connectSrcProblems(withConnect(`${pinned} https://api.example.test`)), [
      "connect-src allows https://api.example.test",
    ]);
    assert.deepEqual(connectSrcProblems(withConnect("connect-src *")), [
      "connect-src allows *",
      "connect-src no longer lists 'self'",
      "connect-src no longer lists https://stats.mctl.ai",
    ]);
    assert.deepEqual(connectSrcProblems(withConnect("img-src-fixture 'none'")), [
      "expected one connect-src directive, found 0",
    ]);
    assert.deepEqual(connectSrcProblems(`${withConnect(pinned)}; CONNECT-SRC https://api.example.test`), [
      "expected one connect-src directive, found 2",
    ]);
    assert.deepEqual(connectSrcProblems(`${withConnect(pinned)}, ${withConnect(pinned)}`), [
      "more than one policy in the header",
    ]);
    assert.deepEqual(connectSrcProblems(null), ["no Content-Security-Policy header"]);
  });
});

// ---------------------------------------------------------------------------
// 4. The MCP views

/**
 * What a view says to its host. `tools/call` asks the host to call an Academy
 * tool, which needs no model. Not here, and never to be added without a
 * decision: ui/message and ui/update-model-context, which put text in front of
 * the host's model, anything under sampling/, and the same requests made through
 * ChatGPT's own bridge (`window.openai.sendFollowUpMessage` is its alias of
 * ui/message).
 */
const VIEW_METHODS = new Set([
  "tools/call",
  "ui/initialize",
  "ui/notifications/host-context-changed",
  "ui/notifications/initialized",
  "ui/notifications/size-changed",
  "ui/notifications/tool-cancelled",
  "ui/notifications/tool-input",
  "ui/notifications/tool-result",
  "ui/open-link",
  "ui/resource-teardown",
]);
/** A string that names a method of the host bridge or of MCP. */
const METHOD_LIKE =
  /^(ui|tools|resources|prompts|sampling|elicitation|completion|logging|roots|notifications)\//;
/** A view reaches nothing: not even this origin. */
const VIEW_NETWORK_GLOBALS = new Set([...NETWORK_GLOBALS, "RTCPeerConnection", "Worker", "SharedWorker"]);
/**
 * What a view takes off the page's global object (`window`, `window.parent`).
 * A host adds its bridge there, so a new member is looked at first.
 */
const VIEW_PAGE_MEMBERS = new Set([
  "ResizeObserver",
  "addEventListener",
  // A number: the frame's own width, which the session view 1.2.0 reports in size-changed (a host that applies the
  // reported width must not see the scrollbar gutter subtracted, or it narrows the frame step by step).
  "innerWidth",
  "parent",
  "postMessage",
  "removeEventListener",
]);
/** ChatGPT's bridge, refused however it is reached (`parent.openai` too). */
const VIEW_HOST_BRIDGE = "openai";
const VIEW_CSP_LISTS = ["connectDomains", "resourceDomains", "frameDomains", "baseUriDomains"];

/** @returns {string[]} what is wrong with the document of one view */
function viewDocumentProblems(file, html) {
  const problems = [];
  const markup = markupOf(html);
  const attributes = tagAttributes(markup);
  if (loadsScript(attributes)) problems.push(`${file}: loads a script from a URL`);
  const { code, blocks } = inlineScripts(html);
  problems.push(...unreadScriptProblems(file, html, blocks));
  const inline = attributes.some((a) => a.valued && (/^on[a-z]+$/.test(a.name) || a.name === "srcdoc"));
  if (inline || /javascript:/i.test(markup)) {
    problems.push(
      `${file}: code in the markup (an inline handler, srcdoc or a javascript: URL) is not read here`,
    );
  }
  let source;
  try {
    source = parseCode(file, code, ts.ScriptKind.JS);
  } catch (err) {
    return [...problems, err.message];
  }
  const at = (node) => `${file}:${lineOf(source, node)}`;
  for (const { name, node } of globalUses(source, VIEW_NETWORK_GLOBALS)) {
    problems.push(`${at(node)}: ${name} reaches the network, and a view reaches nothing`);
  }
  for (const { node } of moduleSpecifiers(source)) problems.push(`${at(node)}: a view imports nothing`);
  problems.push(...globalObjectProblems(source, at), ...codeFromTextProblems(source, at));
  walk(source, (node) => {
    const member = memberRead(node);
    if (member === "sendBeacon") {
      problems.push(`${at(node)}: sendBeacon reaches the network, and a view reaches nothing`);
    }
    const bare = ts.isIdentifier(node) && node.text === VIEW_HOST_BRIDGE && !isMemberName(node);
    if (bare || member === VIEW_HOST_BRIDGE) {
      problems.push(
        `${at(node)}: ${VIEW_HOST_BRIDGE} is the host's own bridge, which can ask for a model turn`,
      );
    }
    const offPage =
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      isGlobalObject(node.expression);
    if (offPage && member !== undefined && !VIEW_PAGE_MEMBERS.has(member)) {
      problems.push(`${at(node)}: ${node.getText(source)} is not a reviewed member (see VIEW_PAGE_MEMBERS)`);
    }
    const names = ts.isStringLiteralLike(node) || ts.isTemplateHead(node);
    if (names && METHOD_LIKE.test(node.text) && !VIEW_METHODS.has(node.text)) {
      problems.push(`${at(node)}: ${node.text} is not a reviewed request of a view (see VIEW_METHODS)`);
    }
  });
  return problems;
}

/** @returns {string[]} what is wrong with the CSP a view resource declares in `_meta` */
function viewCspProblems(label, meta) {
  const csp = meta?.ui?.csp;
  if (!csp || typeof csp !== "object") return [`${label}: declares no ui.csp`];
  const problems = [];
  for (const [list, value] of Object.entries(csp)) {
    if (!VIEW_CSP_LISTS.includes(list)) problems.push(`${label}: ${list} is not a known CSP list`);
    else if (!Array.isArray(value) || value.length > 0) {
      problems.push(`${label}: ${list} is not empty (${JSON.stringify(value)})`);
    }
  }
  if (!("connectDomains" in csp)) problems.push(`${label}: declares no connectDomains`);
  return problems;
}

/** The functions of a view module that section 4 calls. */
const REGISTRAR = /^register\w*Widget$/;

/**
 * The arguments after `server` that a registrar requires. The session view's per-read check is required (it throws
 * without one); this check passes one that lets every read through, so the document itself is what gets read.
 * @type {Record<string, unknown[]>}
 */
const REGISTRAR_ARGS = { registerSessionWidget: [async () => null] };

/** True for `export function`, which the check can call by its name. */
function isNamedExport(fn) {
  const kinds = (fn.modifiers ?? []).map((modifier) => modifier.kind);
  return kinds.includes(ts.SyntaxKind.ExportKeyword) && !kinds.includes(ts.SyntaxKind.DefaultKeyword);
}

/**
 * The places where the module of a view registers a resource. A registration is
 * seen only by running it, so each has to be a statement of its own in an
 * exported register*Widget function: no branch, loop or other function can then
 * keep one from the check, and the count of those that ran shows an early return.
 *
 * @returns {{ problems: string[], sites: number }}
 */
function registrationSites(file, text) {
  const source = parseCode(file, text, ts.ScriptKind.JS);
  const problems = [];
  let sites = 0;
  walk(source, (node) => {
    if (memberRead(node) !== "registerResource") return;
    sites += 1;
    const call = node.parent;
    const body = call.parent?.parent;
    const fn = body?.parent;
    const plain =
      ts.isCallExpression(call) &&
      call.expression === node &&
      ts.isExpressionStatement(call.parent) &&
      // Undefined for a registration at the top level of the module.
      fn !== undefined &&
      ts.isFunctionDeclaration(fn) &&
      fn.body === body &&
      isNamedExport(fn) &&
      REGISTRAR.test(fn.name.text);
    if (!plain) {
      problems.push(
        `${file}:${lineOf(source, node)}: registerResource is not a statement of its own in an exported register*Widget function`,
      );
    }
  });
  return { problems, sites };
}

/**
 * What is wrong with the resources `register` adds: each has to serve `html`,
 * the document that was read, and to declare an empty CSP. A document that no
 * resource serves, and a registration that did not run, are problems too: their
 * CSP or their content was not seen.
 *
 * @param {string} label
 * @param {string} html
 * @param {Array<(server: any) => void>} register
 * @param {number} sites how many registrations the module names
 */
async function viewRegistrationProblems(label, html, register, sites) {
  const registered = [];
  const server = {
    registerResource: (name, uri, config, readResource) => registered.push({ uri, config, readResource }),
  };
  for (const fn of register) fn(server);
  const problems = [];
  if (registered.length !== sites) {
    problems.push(`${label}: registrations named: ${sites}, run: ${registered.length}`);
  }
  let served = 0;
  for (const { uri, config, readResource } of registered) {
    const where = `${label} as ${uri}`;
    problems.push(...viewCspProblems(where, config?._meta));
    const { contents } = await readResource();
    if (!(contents?.length > 0)) problems.push(`${where}: returns no content, so nothing was checked`);
    for (const content of contents ?? []) {
      if (content.text === html) served += 1;
      else problems.push(`${where}: serves a document this check did not read`);
      problems.push(...viewCspProblems(`${where}, when read`, content._meta));
    }
  }
  if (served === 0) problems.push(`${label}: no registered resource serves this document`);
  return problems;
}

describe("the MCP views", () => {
  // An HTML document under server/ with another name fails the server scan
  // above, and so does a resource registered outside the module of a view.
  test("there are views to check", () => {
    assert.ok(VIEWS.length > 0, "no view found");
  });

  for (const file of VIEWS) {
    test(`${file} reaches nothing and asks for no model turn`, async () => {
      const html = read(file);
      assert.deepEqual(viewDocumentProblems(file, html), []);
      // The module next to the document registers it.
      const moduleFile = viewModuleOf(file);
      const { problems, sites } = registrationSites(moduleFile, read(moduleFile));
      assert.deepEqual(problems, []);
      const module = await import(pathToFileURL(join(ROOT, moduleFile)).href);
      const register = Object.entries(module)
        .filter(([name, value]) => REGISTRAR.test(name) && typeof value === "function")
        .map(
          ([name, value]) =>
            (/** @type {any} */ server) =>
              value(server, ...(REGISTRAR_ARGS[name] ?? [])),
        );
      assert.deepEqual(await viewRegistrationProblems(file, html, register, sites), []);
    });
  }

  test("red: a view that asks for a model turn or reaches the network", () => {
    const view = (script) => `<!doctype html>\n<html><body><script>\n${script}\n</script></body></html>\n`;
    const check = (script) => viewDocumentProblems("fixture-widget.html", view(script));
    const post = (method) => `window.parent.postMessage({ jsonrpc: "2.0", id: 1, method: ${method} }, "*");`;
    assert.deepEqual(check(post('"tools/call"')), []);

    for (const method of [
      '"ui/message"',
      "'ui/update-model-context'",
      '"sampling/createMessage"',
      "`ui/${name}`",
    ]) {
      assertReported(
        check(post(method)),
        /fixture-widget\.html:3: .* is not a reviewed request of a view/,
        method,
      );
    }
    assertReported(
      check('const method = "ui/" + "message";'),
      /ui\/ is not a reviewed request of a view/,
      "method name put together",
    );
    assertReported(
      check('fetch("/api/attempts");'),
      /fixture-widget\.html:3: fetch reaches the network, and a view reaches nothing/,
      "same-origin fetch",
    );
    for (const name of [
      "XMLHttpRequest",
      "WebSocket",
      "EventSource",
      "WebTransport",
      "RTCPeerConnection",
      "Worker",
      "SharedWorker",
    ]) {
      assertReported(check(`new ${name}(target);`), `:3: ${name} reaches the network`, name);
    }
    assertReported(
      check('navigator.sendBeacon("https://api.example.test/");'),
      /sendBeacon reaches the network/,
      "beacon",
    );
    assertReported(check('import("https://cdn.example.test/sdk.js");'), /a view imports nothing/, "import");
    assertReported(check("const = ;"), /does not parse/, "syntax error");
    assertReported(
      viewDocumentProblems("fixture-widget.html", '<script src="https://cdn.example.test/sdk.js"></script>'),
      /loads a script from a URL/,
      "external script",
    );
    assertReported(
      viewDocumentProblems("fixture-widget.html", '<script>\nconst a = 1;\n</script><script>fetch("/x")'),
      /2 script tags, of which 1 could be read/,
      "unclosed script",
    );
    // "</script >" ends the block for a browser, so what follows it is markup.
    assertReported(
      viewDocumentProblems(
        "fixture-widget.html",
        `<script>/*</script ><img src=x onerror="fetch('https://api.example.test/')">*/</script>`,
      ),
      /code in the markup/,
      "a handler after an end tag that carries a space",
    );
    for (const markup of [
      `<button onclick="fetch('https://api.example.test/')">Ask</button>`,
      `<svg/onload="fetch('https://api.example.test/')"></svg>`,
      `<a title="ask"onclick="fetch('https://api.example.test/')">Ask</a>`,
      `<img alt=">" onerror="fetch('https://api.example.test/')">`,
      `<iframe srcdoc="&lt;script&gt;"></iframe>`,
      `<a href="javascript:fetch('https://api.example.test/')">Ask</a>`,
    ]) {
      assertReported(
        viewDocumentProblems("fixture-widget.html", `${markup}<script>\nconst onclick = 1;\n</script>`),
        /code in the markup/,
        markup,
      );
    }
    for (const markup of [
      '<script/src="https://cdn.example.test/sdk.js"></script>',
      '<script type="module"src="https://cdn.example.test/sdk.js"></script>',
      '<svg><script href="https://cdn.example.test/sdk.js"></script></svg>',
      '<svg><script xlink:href="https://cdn.example.test/sdk.js"></script></svg>',
    ]) {
      assertReported(
        viewDocumentProblems("fixture-widget.html", markup),
        /loads a script from a URL/,
        markup,
      );
    }
    // What a script block says is read by the parser above, not as markup, and
    // an attribute is not a handler for containing "on".
    assert.deepEqual(
      viewDocumentProblems(
        "fixture-widget.html",
        [
          '<p data-online="yes" title="turn on = off">only a <b>view</b></p><a href="#x">x</a>',
          "<script>",
          'const unsafe = (url, i) => i<url.length && url.startsWith("javascript:");',
          "</script>",
        ].join("\n"),
      ),
      [],
    );
  });

  test("red: a view that asks its host through a bridge, or hides what it takes off the page", () => {
    const view = (script) => `<!doctype html>\n<html><body><script>\n${script}\n</script></body></html>\n`;
    const check = (script) => viewDocumentProblems("fixture-widget.html", view(script));
    for (const script of [
      'window.openai.sendFollowUpMessage({ prompt: "Explain this answer" });',
      'openai.sendFollowUpMessage({ prompt: "Explain this answer" });',
      'parent.openai.sendFollowUpMessage({ prompt: "Explain this answer" });',
      'document.defaultView["openai"].sendFollowUpMessage({});',
      "const { openai: bridge } = event.source;",
    ]) {
      assertReported(check(script), /:3: openai is the host's own bridge/, script);
    }
    for (const [script, member] of [
      ['window.claude.complete("Explain");', "window.claude"],
      ['window.parent.claude.complete("Explain");', "window.parent.claude"],
      ['window["assistant"].ask("Explain");', 'window["assistant"]'],
    ]) {
      assertReported(check(script), `:3: ${member} is not a reviewed member`, script);
    }
    for (const script of [
      "const { openai } = window;",
      "const host = window.parent;",
      'window["open" + "ai"].sendFollowUpMessage({});',
    ]) {
      assertReported(check(script), /the global object .* is used in a way/, script);
    }
    assertReported(check("eval(data.code);"), /:3: eval runs code made from text/, "eval");
    assertReported(check('new Function("return 1");'), /Function runs code made from text/, "Function");
    assert.deepEqual(
      check(
        [
          'const send = (message) => window.parent.postMessage(message, "*");',
          "const resize = window.ResizeObserver ? new ResizeObserver(report) : null;",
          "const mine = (event) => event.source === window.parent;",
          'window.addEventListener("message", receive);',
          'window.removeEventListener("message", receive);',
        ].join("\n"),
      ),
      [],
    );
  });

  test("red: a view whose CSP allows an origin, or whose CSP was not seen", async () => {
    const empty = { connectDomains: [], resourceDomains: [] };
    const resource = (listMeta, readMeta = listMeta, text = "<p>view</p>") => [
      (server) =>
        server.registerResource("fixture", "ui://fixture/1", { _meta: listMeta }, async () => ({
          contents: [{ uri: "ui://fixture/1", text, _meta: readMeta }],
        })),
    ];
    const check = (...args) => viewRegistrationProblems("fixture", "<p>view</p>", resource(...args), 1);
    assert.deepEqual(await check({ ui: { csp: empty } }), []);

    const open = { ui: { csp: { ...empty, connectDomains: ["https://api.example.test"] } } };
    assert.deepEqual(await check(open, { ui: { csp: empty } }), [
      'fixture as ui://fixture/1: connectDomains is not empty (["https://api.example.test"])',
    ]);
    assert.deepEqual(await check({ ui: { csp: empty } }, open), [
      'fixture as ui://fixture/1, when read: connectDomains is not empty (["https://api.example.test"])',
    ]);
    assertReported(await check({ ui: {} }), /declares no ui\.csp/, "no csp");
    assertReported(
      await check({ ui: { csp: { resourceDomains: [] } } }),
      /declares no connectDomains/,
      "no list",
    );
    assertReported(
      await check({ ui: { csp: { ...empty, scriptDomains: [] } } }),
      /scriptDomains is not a known CSP list/,
      "unknown list",
    );
    assertReported(
      await check({ ui: { csp: { ...empty, frameDomains: true } } }),
      /frameDomains is not empty \(true\)/,
      "not a list",
    );
    assertReported(
      await check({ ui: { csp: { ...empty, frameDomains: ["https://chat.example.test"] } } }),
      /frameDomains is not empty/,
      "another list",
    );
    assertReported(
      await check({ ui: { csp: empty } }, { ui: { csp: empty } }, "<p>another document</p>"),
      /no registered resource serves this document/,
      "served by nothing",
    );
    assertReported(
      await viewRegistrationProblems("fixture", "<p>view</p>", [], 0),
      /no registered resource serves this document/,
      "no registration found",
    );
  });

  test("red: a view module that serves something else, or keeps a registration from the check", async () => {
    const meta = { ui: { csp: { connectDomains: [] } } };
    const serve =
      (uri, ...contents) =>
      (server) =>
        server.registerResource("fixture", uri, { _meta: meta }, async () => ({ contents }));
    const document = { text: "<p>view</p>", _meta: meta };
    const real = serve("ui://fixture/1", document);
    const check = (register, sites = register.length) =>
      viewRegistrationProblems("fixture", document.text, register, sites);
    assert.deepEqual(await check([real, serve("ui://fixture/2", document)]), []);

    const unread = {
      "an altered copy": { text: '<p>view</p><script>fetch("/x")</script>', _meta: meta },
      "bytes instead of text": { blob: "PHA+dmlldzwvcD4=", _meta: meta },
    };
    for (const [label, content] of Object.entries(unread)) {
      assert.deepEqual(
        await check([real, serve("ui://fixture/2", content)]),
        ["fixture as ui://fixture/2: serves a document this check did not read"],
        label,
      );
    }
    assert.deepEqual(await check([real, serve("ui://fixture/2")]), [
      "fixture as ui://fixture/2: returns no content, so nothing was checked",
    ]);
    assert.deepEqual(await check([real], 2), ["fixture: registrations named: 2, run: 1"]);

    const module = (text) => registrationSites("fixture-widget.mjs", text);
    assert.deepEqual(
      module(
        'export function registerFixtureWidget(server) {\n  server.registerResource("a");\n  server.registerResource("b");\n}\n',
      ),
      { problems: [], sites: 2 },
    );
    for (const text of [
      "function registerFixtureWidget(server) { server.registerResource(); }",
      "export default function registerFixtureWidget(server) { server.registerResource(); }",
      "export function registerFixtureApp(server) { server.registerResource(); }",
      "export function registerFixtureWidget(server) { if (server.open) server.registerResource(); }",
      "export function registerFixtureWidget(server) { if (server.open) { server.registerResource(); } }",
      "export function registerFixtureWidget(server) { for (const a of []) { server.registerResource(a); } }",
      "export function registerFixtureWidget(server) { function later() { server.registerResource(); } }",
      "export function registerFixtureWidget(server) { return server.registerResource(); }",
      "export function registerFixtureWidget(server) { run(server.registerResource); }",
      "export const registerFixtureWidget = (server) => { server.registerResource(); };",
      "server.registerResource();",
      "export function registerFixtureWidget(server) { server.registerResource.name; }",
    ]) {
      const found = module(`${text}\n`);
      assert.equal(found.sites, 1, text);
      assertReported(
        found.problems,
        /fixture-widget\.mjs:1: registerResource is not a statement of its own/,
        text,
      );
    }
  });
});
