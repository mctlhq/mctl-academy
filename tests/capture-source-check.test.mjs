import { test } from "node:test";
import assert from "node:assert/strict";

import { checkSources, fetchSource, GONE_STATUSES } from "../scripts/capture-source.mjs";
import { movedTo, stripAgentFrontMatter } from "../scripts/lib/content-model.mjs";
import { fetchText } from "../scripts/discover-docs.mjs";
import { sha256 } from "../scripts/lib/snapshot-store.mjs";
import { parseDriftReport, umbrellaBody } from "../scripts/drift-intake.mjs";

const SAME = "same bytes";
const httpError = (status) => Object.assign(new Error(`fetch: HTTP ${status}`), { httpStatus: status });

function source(id, overrides = {}) {
  return {
    path: `content/sources/${id}.yaml`,
    data: {
      id,
      url: `https://docs.example/${id}.md`,
      sha256: sha256(Buffer.from(SAME, "utf8")),
      status: "current",
      ...overrides,
    },
  };
}

/** Runs checkSources over `responses` (id -> text | Error). */
async function run(responses, { markDrifted = true, statuses = {} } = {}) {
  const sources = Object.keys(responses).map((id) =>
    source(id, statuses[id] ? { status: statuses[id] } : {}),
  );
  const writes = new Map();
  const lines = [];
  const code = await checkSources({
    sources,
    markDrifted,
    fetcher: async (url) => {
      const r = responses[url.replace("https://docs.example/", "").replace(".md", "")];
      if (r instanceof Error) throw r;
      return r;
    },
    write: (path, data) => writes.set(path, { ...data }),
    log: (l) => lines.push(l),
    logError: (l) => lines.push(l),
  });
  return { code, writes, report: lines.join("\n") };
}

test("404 and 410 are the only statuses read as gone", () => {
  assert.deepEqual([...GONE_STATUSES].sort(), [404, 410]);
});

test("a page the host reports gone is deprecated and reported, not a failed read", async () => {
  for (const status of [404, 410]) {
    const { code, writes, report } = await run({ a: SAME, b: httpError(status) });
    assert.equal(code, 2, `HTTP ${status} is a finding`);
    assert.equal(writes.get("content/sources/b.yaml")?.status, "deprecated");
    assert.equal(writes.has("content/sources/a.yaml"), false);
    const { rows, errors } = parseDriftReport(report);
    assert.deepEqual(errors, []);
    assert.deepEqual(
      rows.map((r) => [r.id, r.newHash]),
      [["b", "gone"]],
    );
  }
});

test("a page redirected to a different one is deprecated like a gone page, with its new address", async () => {
  const moved = Object.assign(
    new Error("fetch: redirected to https://docs.example/hub.md, a different page"),
    {
      movedTo: "https://docs.example/hub.md",
    },
  );
  const { code, writes, report } = await run({ a: SAME, b: moved });
  assert.equal(code, 2, "a move is a finding, not an unreadable source");
  assert.equal(writes.get("content/sources/b.yaml")?.status, "deprecated");
  const { rows, errors } = parseDriftReport(report);
  assert.deepEqual(errors, []);
  assert.deepEqual(
    rows.map((r) => [r.id, r.newHash, r.url, r.movedTo]),
    [["b", "gone", "https://docs.example/b.md", "https://docs.example/hub.md"]],
  );
  const body = umbrellaBody({ week: "2026-W48", rows });
  assert.match(body, /moved to https:\/\/docs\.example\/hub\.md/);
  assert.doesNotMatch(body, /gone \(404\/410/);
});

test("any other failed read still fails the run: could not observe is not absent", async () => {
  for (const err of [httpError(403), httpError(500), httpError(429), new Error("timed out")]) {
    const { code, writes } = await run({ a: SAME, b: err });
    assert.equal(code, 3);
    assert.equal(writes.has("content/sources/b.yaml"), false, "an unread source must not be marked");
  }
});

test("one unreadable source does not keep observed drift unmarked", async () => {
  const { code, writes } = await run({ a: "changed bytes", b: httpError(503), c: httpError(404) });
  assert.equal(code, 3, "an unreadable source is reported, never read as clean");
  assert.equal(writes.get("content/sources/a.yaml")?.status, "drifted");
  assert.equal(writes.get("content/sources/c.yaml")?.status, "deprecated");
});

test("without --mark-drifted nothing is written", async () => {
  const { code, writes } = await run({ a: "changed", b: httpError(404) }, { markDrifted: false });
  assert.equal(code, 2);
  assert.equal(writes.size, 0);
});

test("a clean check exits 0", async () => {
  assert.equal((await run({ a: SAME })).code, 0);
});

test("the umbrella issue marks a gone page deprecated and does not offer a recapture of the dead URL", () => {
  const rows = [{ id: "b", url: "https://docs.example/b.md", oldHash: "abc", newHash: "gone" }];
  const body = umbrellaBody({ week: "2026-W48", rows });
  assert.match(body, /marked deprecated/);
  assert.doesNotMatch(body, /snapshot:capture/);
});

test("Source drift still quarantines observed drift when a source could not be read", async () => {
  const { readFileSync, mkdtempSync, writeFileSync } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { parse } = await import("yaml");
  const wf = parse(readFileSync(new URL("../.github/workflows/source-drift.yml", import.meta.url), "utf8"));
  const steps = wf.jobs.drift.steps;
  const check = steps.find((s) => s.id === "check");
  const branch = /case "\$code" in[\s\S]*?\n\s*esac/.exec(check.run);
  assert.match(check.run, /--check --mark-drifted 2>&1 \| tee drift\.txt/, "ERROR rows must reach drift.txt");
  assert.ok(branch, "the exit code is not read as a set of codes");

  const outcome = (code, report) => {
    const dir = mkdtempSync(join(tmpdir(), "drift-case-"));
    writeFileSync(join(dir, "drift.txt"), report);
    writeFileSync(join(dir, "out"), "");
    let status = 0;
    try {
      execFileSync("bash", ["-c", `set -euo pipefail\ncode=${code}\n${branch[0]}`], {
        cwd: dir,
        env: { ...process.env, GITHUB_OUTPUT: join(dir, "out") },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      status = err.status;
    }
    const out = Object.fromEntries(
      readFileSync(join(dir, "out"), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("=")),
    );
    return { status, out };
  };
  const row = "DRIFTED  src-a  aaaaaaaaaaaa -> bbbbbbbbbbbb  https://docs.example/a.md\n";
  assert.deepEqual(outcome(3, row), { status: 0, out: { unreachable: "true", drifted: "true" } });
  assert.deepEqual(outcome(3, "ERROR    src-b: HTTP 503\n"), {
    status: 0,
    out: { unreachable: "true", drifted: "false" },
  });
  assert.deepEqual(outcome(2, row), { status: 0, out: { drifted: "true" } });
  assert.deepEqual(outcome(0, ""), { status: 0, out: { drifted: "false" } });
  for (const code of [1, 137, 127]) assert.equal(outcome(code, row).status, 1, `exit ${code} must fail`);

  const last = steps.at(-1);
  assert.match(last.if, /steps\.check\.outputs\.unreachable == 'true'/);
  assert.match(last.if, /!cancelled\(\)/);
  assert.match(last.run, /exit 1/);
  assert.equal(last["continue-on-error"], undefined, "the red step must be able to turn the run red");
  const quarantine = steps.findIndex((s) => /quarantine-drifted-questions/.test(s.run ?? ""));
  assert.ok(quarantine > 0 && quarantine < steps.length - 1, "the red step must come after the quarantine");
});

test("a deprecated source is skipped: neither gone nor changed bytes is a new finding", async () => {
  const fetched = [];
  const sources = [source("a"), source("b", { status: "deprecated" })];
  const writes = new Map();
  const code = await checkSources({
    sources,
    markDrifted: true,
    fetcher: async (url) => {
      fetched.push(url);
      throw httpError(404);
    },
    write: (path, data) => writes.set(path, { ...data }),
    log: () => {},
    logError: () => {},
  });
  assert.equal(code, 2, "only the newly gone source is a finding");
  assert.deepEqual(fetched, ["https://docs.example/a.md"]);
  assert.equal(writes.has("content/sources/b.yaml"), false, "deprecated is never overwritten");
  const again = await run({ b: "changed bytes" }, { statuses: { b: "deprecated" } });
  assert.equal(again.code, 0, "a deprecated source alone leaves the check clean");
  assert.equal(again.writes.size, 0);
});

test("the umbrella issue says a deprecated status is restored by hand", () => {
  const rows = [{ id: "b", url: "https://docs.example/b.md", oldHash: "abc", newHash: "gone" }];
  const body = umbrellaBody({ week: "2026-W48", rows });
  assert.match(body, /by hand/);
});

test("movedTo tells a different page from the same page behind a cosmetic redirect", () => {
  const page = "https://docs.tavily.com/examples/quick-tutorials/map-api.md";
  assert.equal(movedTo(page, page), null);
  assert.equal(movedTo(page, "https://docs.tavily.com/examples/quick-tutorials/map-api"), null);
  assert.equal(movedTo(page, "https://docs.tavily.com/examples/quick-tutorials/map-api/"), null);
  assert.equal(movedTo(page, `${page}?ref=x#top`), null);
  assert.equal(
    movedTo(page, "https://docs.tavily.com/documentation/api-reference/endpoint/map.md"),
    "https://docs.tavily.com/documentation/api-reference/endpoint/map.md",
  );
  assert.equal(movedTo(page, "https://docs.nebius.com/examples/quick-tutorials/map-api.md") !== null, true);
  // Could not compare is not "same page".
  assert.equal(movedTo(page, "not a url"), "not a url");
});

test("capture refuses a page whose URL now redirects to a different page", async () => {
  const real = globalThis.fetch;
  const from = "https://docs.tavily.com/examples/quick-tutorials/map-api.md";
  const landing = (url) => {
    const res = new Response("body");
    Object.defineProperty(res, "url", { value: url });
    return /** @type {typeof fetch} */ (/** @type {unknown} */ (async () => res));
  };
  try {
    globalThis.fetch = landing("https://docs.tavily.com/documentation/api-reference/endpoint/map.md");
    await assert.rejects(fetchSource(from, { verifyPin: false }), (/** @type {any} */ e) => {
      assert.match(e.message, /a different page/);
      assert.equal(e.movedTo, "https://docs.tavily.com/documentation/api-reference/endpoint/map.md");
      return true;
    });
    globalThis.fetch = landing(from);
    assert.equal(await fetchSource(from, { verifyPin: false }), "body");
  } finally {
    globalThis.fetch = real;
  }
});

const AGENT_BLOCK = "---\nagent:\n  instructions: Use this search API.\n  method: GET\n---\n\n";

async function withPage(url, body, run) {
  const original = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (
    async () => ({ ok: true, status: 200, url, text: async () => body })
  );
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

test("both fetchers drop the host's agent front matter", async () => {
  const url = "https://docs.nebius.com/observability/alerts.md";
  for (const fetcher of [fetchSource, fetchText]) {
    assert.equal(await withPage(url, `${AGENT_BLOCK}# Page\n`, () => fetcher(url)), "# Page\n");
  }
});

test("anything else that looks like front matter stays part of the document", () => {
  for (const text of [
    "---\ntitle: Page\n---\n\n# Page\n",
    "---\nagent:\n  method: GET\ntitle: Page\n---\n\n# Page\n",
    "---\ntitle: Page\nagent:\n  method: GET\n---\n\n# Page\n",
    `# Page\n\n${AGENT_BLOCK}`,
    "---\nagent:\n  method: GET\n\n# Page\n",
  ]) {
    assert.equal(stripAgentFrontMatter(text), text);
  }
});

test("only the block and its one separating blank line are dropped", () => {
  for (const page of ["# Page\n", "\n# Page\n", "\n\n# Page\n"]) {
    assert.equal(stripAgentFrontMatter(AGENT_BLOCK + page), page);
  }
  const crlf = (text) => text.replaceAll("\n", "\r\n");
  assert.equal(stripAgentFrontMatter(crlf(`${AGENT_BLOCK}# Page\n`)), crlf("# Page\n"));
});

test("a blank or comment line makes it a different block", () => {
  for (const inner of [
    "agent:\n  method: GET\n\n  endpoint: x",
    "agent:\n  method: GET\n# Search API\n  endpoint: x",
    "agent:\n  method: GET\n\n# Page\n  documentation: Setup guide",
    "agent:\n  instructions: x\n\n# Page\n\n  method: GET",
    "# Page\nagent:\n  method: GET",
  ]) {
    const page = `---\n${inner}\n---\n\nAfter the break.\n`;
    assert.equal(stripAgentFrontMatter(page), page);
  }
});

test("a bare carriage return cannot carry a sibling key out of the hash", () => {
  const page = "---\nagent:\n  method: GET\rtitle: Page\n---\n\n# Page\n";
  assert.equal(stripAgentFrontMatter(page), page);
});

test("the YAML parser decides what the block is", () => {
  for (const inner of ["\tmethod: GET", "  a: 1\nagent:\n  b: 2", "  just text"]) {
    const page = `---\nagent:\n${inner}\n---\n\n# Page\n`;
    assert.equal(stripAgentFrontMatter(page), page);
  }
});

test("the first line of the block is a bare agent:", () => {
  for (const inner of [
    "agent: {method: GET}",
    "agent: {method: GET, title: Setup}",
    "agent: {method: GET,\n  endpoint: x, title: Setup}",
    "agent: &a\n  method: GET",
    "agent: # Search API\n  method: GET",
    "agent: {a: 1} # c\rtitle: Page",
    "agent:\n  a: 1\n...\ntitle: Page",
  ]) {
    const page = `---\n${inner}\n---\n\n# Page\n`;
    assert.equal(stripAgentFrontMatter(page), page);
  }
});

test("an unterminated block of indented lines is matched in linear time", () => {
  const text = `---\nagent:\n${"\t\t\n".repeat(50_000)}`;
  const started = performance.now();
  assert.equal(stripAgentFrontMatter(text), text);
  assert.ok(performance.now() - started < 1000);
});

const HOST_BLOCK_FIELDS = [
  "agent:",
  "  instructions: Use this search API to find relevant content across this site.",
  "  endpoint: https://docs.nebius.com/.well-known/search?q={query}",
  "  method: GET",
  "  documentation: https://developers.cloudflare.com/ai-search/how-to/search-for-agents/",
].join("\n");

test("the block the docs hosts send is dropped whole", () => {
  assert.equal(stripAgentFrontMatter(`---\n${HOST_BLOCK_FIELDS}\n---\n\n# Page\n`), "# Page\n");
});

test("a block with no closing line of its own cannot take page content with it", () => {
  for (const block of [HOST_BLOCK_FIELDS, "agent:\n  method: GET"]) {
    for (const rest of [
      "\n\n# Page",
      "\n# Page",
      "\n\n# Page\n",
      "\n\n# Page\n\n    npm run build",
      "\n\n# Page\n\n  A paragraph indented by two.",
      "\n# Page\n  A line under the heading.",
      "\n\n    method: DELETE",
      "\n  and the value goes on",
    ]) {
      const page = `---\n${block}${rest}\n---\n\nAfter the break.\n`;
      for (const text of [page, page.replaceAll("\n", "\r\n")]) {
        assert.equal(stripAgentFrontMatter(text), text);
      }
    }
  }
});
