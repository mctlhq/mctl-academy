// The files that list the Academy's MCP endpoints outside this site
// (docs/mcp-distribution.md): the official MCP Registry entries in
// mcp-registry/ and the Gemini CLI extension manifest. Each must point at the
// endpoint the guide names, carry the app's version, and keep certification
// naming out of listing text (LEGAL.md). No network: the registry's own
// `mcp-publisher validate` runs in .github/workflows/mcp-registry.yml.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { MCP_ME_URL, MCP_SERVER_KEY, MCP_URL } from "../client/src/seo/mcpGuide.mjs";

const ROOT = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, ROOT), "utf8");
const readJson = (path) => JSON.parse(read(path));
const APP_VERSION = readJson("package.json").version;

/** The schema mcp-publisher v1.8.23 accepts (pkg/model CurrentSchemaURL). */
const REGISTRY_SCHEMA = "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json";
/** The namespace this repository's GitHub OIDC token proves. */
const NAMESPACE = "io.github.mctlhq/";
const REGISTRY_DIR = "mcp-registry/";
const WORKFLOW = ".github/workflows/mcp-registry.yml";
const GEMINI = "gemini-extension.json";

/** Each registry entry and the endpoint it must describe: two servers, not two transports of one. */
const REGISTRY_ENTRIES = Object.freeze({
  "mcp-registry/mctl-academy.server.json": { name: `${NAMESPACE}mctl-academy`, url: MCP_ME_URL },
  "mcp-registry/mctl-academy-catalog.server.json": { name: `${NAMESPACE}mctl-academy-catalog`, url: MCP_URL },
});

/**
 * Certification naming as content/courses/ records it: every `prepares_for`,
 * and each of its words the vendor-neutral title does not use (the rule of
 * courseVendorNames in scripts/validate-content.mjs).
 */
function certificationNaming() {
  const names = [];
  const vendors = new Set();
  for (const file of readdirSync(new URL("content/courses/", ROOT)).filter((f) => f.endsWith(".yaml"))) {
    const course = parse(read(`content/courses/${file}`));
    // An independent track names no certification: it adds no name and no vendor word.
    if (course?.track === "independent") {
      if (course.prepares_for !== undefined)
        throw new Error(`content/courses/${file} is independent but has prepares_for`);
      continue;
    }
    if (typeof course?.prepares_for !== "string" || typeof course?.title !== "string") {
      throw new Error(`content/courses/${file} has no prepares_for or title`);
    }
    names.push(course.prepares_for);
    const titleWords = new Set(course.title.toLowerCase().split(/\s+/));
    for (const raw of course.prepares_for.split(/\s+/)) {
      const word = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
      if (word.length > 1 && !titleWords.has(word.toLowerCase())) vendors.add(word);
    }
  }
  return { names, vendors: [...vendors] };
}

/** Certification names and vendor words found anywhere in a manifest's text. */
function namingIn(text, { names, vendors }) {
  const found = names.filter((name) => text.toLowerCase().includes(name.toLowerCase()));
  for (const vendor of vendors) {
    if (new RegExp(`\\b${vendor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text))
      found.push(vendor);
  }
  return found;
}

describe("MCP Registry entries", () => {
  test("the directory holds exactly the entries checked here", () => {
    // The workflow publishes every *.server.json in the directory; one this test did not know would go out unchecked.
    const files = readdirSync(new URL(REGISTRY_DIR, ROOT))
      .map((f) => `${REGISTRY_DIR}${f}`)
      .sort();
    assert.deepEqual(files, Object.keys(REGISTRY_ENTRIES).sort());
  });

  for (const [path, expected] of Object.entries(REGISTRY_ENTRIES)) {
    describe(path, () => {
      const entry = readJson(path);

      test("names its schema and a name in the OIDC namespace", () => {
        assert.equal(entry.$schema, REGISTRY_SCHEMA);
        assert.equal(entry.name, expected.name);
        assert.match(entry.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
        assert.ok(entry.name.startsWith(NAMESPACE));
      });

      test("describes one streamable HTTP remote: the endpoint the guide names", () => {
        assert.deepEqual(entry.remotes, [{ type: "streamable-http", url: expected.url }]);
        assert.equal(entry.packages, undefined);
      });

      test("carries the app's version, so a dispatch publishes the deployed release", () => {
        assert.equal(entry.version, APP_VERSION);
      });

      test("keeps within the registry's field limits", () => {
        assert.ok(entry.description.length >= 1 && entry.description.length <= 100, entry.description);
        assert.ok(entry.title.length >= 1 && entry.title.length <= 100, entry.title);
        for (const url of [entry.websiteUrl, entry.repository.url, ...entry.icons.map((i) => i.src)]) {
          assert.match(url, /^https:\/\//);
          assert.ok(url.length <= 255, url);
        }
        assert.equal(entry.repository.source, "github");
      });
    });
  }
});

describe("Gemini CLI extension manifest", () => {
  const manifest = readJson(GEMINI);

  test("installs the public endpoint under the guide's server key, and nothing else", () => {
    // /mcp/me is left out on purpose: Gemini CLI registers OAuth clients by DCR or a
    // configured clientId, and the personal endpoint offers neither.
    assert.equal(manifest.name, MCP_SERVER_KEY);
    assert.deepEqual(manifest.mcpServers, { [MCP_SERVER_KEY]: { httpUrl: MCP_URL } });
    assert.deepEqual(Object.keys(manifest).sort(), ["description", "mcpServers", "name", "version"]);
  });

  test("carries the app's version", () => {
    assert.equal(manifest.version, APP_VERSION);
  });

  test("loads no repository context into a user's session", () => {
    // Gemini CLI reads the extension's context file, GEMINI.md unless the manifest names another.
    assert.equal(existsSync(new URL("GEMINI.md", ROOT)), false);
  });
});

describe("what every distribution manifest shares", () => {
  const manifests = [GEMINI, ...Object.keys(REGISTRY_ENTRIES)];

  test("Release Please bumps every manifest's version with the app's", () => {
    const extra = readJson("release-please-config.json").packages["."]["extra-files"] ?? [];
    for (const path of manifests) {
      assert.ok(
        extra.some((f) => f.type === "json" && f.path === path && f.jsonpath === "$.version"),
        `${path} is not in release-please extra-files`,
      );
    }
  });

  test("no certification name or vendor reaches a listing (LEGAL.md)", () => {
    const naming = certificationNaming();
    assert.ok(naming.names.length > 0 && naming.vendors.length > 0, "no certification naming was read");
    for (const path of manifests) assert.deepEqual(namingIn(read(path), naming), [], path);
  });

  test("the naming check finds a vendor it is shown", () => {
    const naming = certificationNaming();
    const course = naming.names[0];
    assert.notDeepEqual(namingIn(`{"description": "Practice for ${course}."}`, naming), []);
  });
});

describe("the publishing workflow", () => {
  const workflow = parse(read(WORKFLOW));
  const job = workflow.jobs.publish;
  const scripts = job.steps.map((s) => s.run ?? "").join("\n");

  test("runs only when dispatched, and only from main", () => {
    assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
    assert.equal(job.if, "github.ref == 'refs/heads/main'");
  });

  test("proves the namespace by OIDC and holds no other write permission", () => {
    assert.deepEqual(workflow.permissions, {});
    assert.deepEqual(job.permissions, { contents: "read", "id-token": "write" });
    assert.match(scripts, /mcp-publisher" login github-oidc/);
  });

  test("validates the directory this test checks", () => {
    assert.match(
      scripts,
      /for f in mcp-registry\/\*\.server\.json; do\s+"\$RUNNER_TEMP\/mcp-publisher" validate "\$f"/,
    );
  });

  describe("the publish step, run with a stand-in registry and publisher", () => {
    const step = job.steps.find((s) => typeof s.run === "string" && / publish "\$f"/.test(s.run));
    const entries = Object.entries(REGISTRY_ENTRIES).map(([path, { name }]) => ({ path, name }));
    const versionUrl = (name) =>
      `https://registry.modelcontextprotocol.io/v0.1/servers/${encodeURIComponent(name)}/versions/${APP_VERSION}`;

    /**
     * Runs the step's script the way a hosted runner does (bash -e), from the
     * repository root, with `curl` answering each entry's lookup with the given
     * status and a publisher that only records what it was asked to publish.
     */
    function runPublish(statusOf) {
      const dir = mkdtempSync(join(tmpdir(), "mcp-registry-"));
      try {
        const bin = join(dir, "bin");
        mkdirSync(bin);
        const lookups = join(dir, "lookups.log");
        const published = join(dir, "published.log");
        const answers = entries.map(
          // Like curl -s -w '%{http_code}': 000 and a non-zero exit when no answer came back.
          ({ name }) =>
            `  ${JSON.stringify(versionUrl(name))}) printf '%s' '${statusOf(name)}'${statusOf(name) === "000" ? "; exit 7" : ""} ;;`,
        );
        writeFileSync(
          join(bin, "curl"),
          [
            "#!/bin/sh",
            'for a in "$@"; do url="$a"; done',
            `echo "$url" >> ${JSON.stringify(lookups)}`,
            'case "$url" in',
            ...answers,
            "  *) printf '000'; exit 7 ;;",
            "esac",
            "",
          ].join("\n"),
        );
        writeFileSync(join(dir, "mcp-publisher"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(published)}\n`);
        for (const f of [join(bin, "curl"), join(dir, "mcp-publisher")]) chmodSync(f, 0o755);
        const run = spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", step.run], {
          cwd: fileURLToPath(ROOT),
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir },
          encoding: "utf8",
        });
        const lines = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []);
        return {
          status: run.status,
          output: run.stdout + run.stderr,
          lookups: lines(lookups),
          published: lines(published),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    test("looks each entry up at its own version, its name URL-encoded", () => {
      const result = runPublish(() => "404");
      assert.deepEqual(result.lookups.sort(), entries.map(({ name }) => versionUrl(name)).sort());
    });

    test("publishes every entry the registry answers 404 for", () => {
      const result = runPublish(() => "404");
      assert.equal(result.status, 0, result.output);
      assert.deepEqual(result.published.sort(), entries.map(({ path }) => `publish ${path}`).sort());
    });

    test("skips an entry already published, so a second dispatch finishes a partial run", () => {
      const [done, missing] = entries;
      const result = runPublish((name) => (name === done.name ? "200" : "404"));
      assert.equal(result.status, 0, result.output);
      assert.deepEqual(result.published, [`publish ${missing.path}`]);
    });

    for (const status of ["500", "429", "000"]) {
      test(`stops without publishing past an entry it could not look up (${status})`, () => {
        // A failed lookup is not "not published": publishing on it could race a listing that is there.
        const result = runPublish(() => status);
        assert.notEqual(result.status, 0);
        assert.deepEqual(result.published, []);
        assert.match(result.output, new RegExp(`answered ${status}`));
      });
    }
  });

  test("runs a publisher pinned by version and checksum", () => {
    assert.match(job.env.MCP_PUBLISHER_VERSION, /^v\d+\.\d+\.\d+$/);
    assert.match(job.env.MCP_PUBLISHER_SHA256, /^[0-9a-f]{64}$/);
    assert.match(scripts, /sha256sum --check --strict/);
  });
});
