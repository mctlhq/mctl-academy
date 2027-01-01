import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isAllowedSourceUrl,
  licenseFilesFor,
  licenseProblem,
  pinnedCommitOf,
} from "../scripts/lib/content-model.mjs";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retainLicenses } from "../scripts/capture-source.mjs";
import { stageSource } from "../scripts/lib/stage-source.mjs";
import { sha256 } from "../scripts/lib/snapshot-store.mjs";

const sha = "2e888d25e0fb671248708659e5b8cfa31ca94918";
const base = "https://raw.githubusercontent.com/temporalio/documentation/";
const activity = base + sha + "/docs/encyclopedia/activities/activity-definition.mdx";
const workflow = base + sha + "/docs/encyclopedia/workflow/workflow-execution/workflow-execution.mdx";

test("ANDS Temporal evidence pins both reviewed pages to upstream main", () => {
  for (const url of [activity, workflow]) {
    assert.equal(isAllowedSourceUrl(url), true);
    assert.deepEqual(pinnedCommitOf(url), { repo: "temporalio/documentation", branch: "main", sha });
  }
});

test("ANDS rejects other revisions, repositories, pages and transports", () => {
  for (const url of [
    activity.replace(sha, "main"),
    workflow.replace(sha, "a".repeat(40)),
    activity.replace("temporalio/", "fork/"),
    activity.replace("definition", "execution"),
    workflow + ".bak",
    activity.replace("https:", "http:"),
    activity.replace("https://", "https://user@"),
    activity.replace(".com/", ".com:8443/"),
    activity.replace("activities/", "activities/../"),
  ]) {
    assert.equal(isAllowedSourceUrl(url), false, url);
    assert.equal(pinnedCommitOf(url), null);
  }
});

const envoy =
  "https://raw.githubusercontent.com/envoyproxy/envoy/7ba34ecb8749e10217dd457ba5a1815f596f04b3/docs/root/intro/arch_overview/upstream/circuit_breaking.rst";
const store = () => {
  const held = new Map();
  return { held, put: async (text) => (held.set(sha256(text), text), sha256(text)) };
};

test("licensed pages name their license files at the pinned commit", () => {
  assert.deepEqual(
    licenseFilesFor(envoy).map((f) => f.name),
    ["LICENSE", "NOTICE"],
  );
  assert.ok(licenseFilesFor(activity)[0].url.endsWith(`/${sha}/LICENSE.md`));
  assert.equal(licenseFilesFor("https://docs.nebius.com/kubernetes/quickstart.md"), null);
});

const reviewed = licenseFilesFor(envoy).map(({ name, sha256: hash }) => ({ name, sha256: hash }));

test("only exactly the reviewed license list is accepted", () => {
  assert.equal(licenseProblem({ url: envoy, license: reviewed }), null);
  assert.equal(licenseProblem({ url: envoy, license: [...reviewed].reverse() }), null);
  const swapped = { name: "NOTICE", sha256: reviewed[0].sha256 };
  for (const license of [
    undefined,
    reviewed.slice(0, 1),
    [reviewed[0], swapped],
    [...reviewed, swapped],
    [...reviewed, reviewed[1]],
    [...reviewed, { name: "COPYING", sha256: reviewed[0].sha256 }],
  ]) {
    assert.match(licenseProblem({ url: envoy, license }), /exactly the reviewed files \(LICENSE, NOTICE\)/);
  }
  const unlicensed = "https://docs.nebius.com/kubernetes/quickstart.md";
  assert.equal(licenseProblem({ url: unlicensed }), null);
  assert.match(licenseProblem({ url: unlicensed, license: reviewed }), /\(none\)/);
});

test("capture refuses a license that is unreadable or not the reviewed one", async () => {
  for (const response of [
    new Response("", { status: 200 }),
    new Response("no", { status: 404 }),
    new Response("some other license"),
  ]) {
    const s = store();
    await assert.rejects(retainLicenses(envoy, s, async () => response.clone()));
    assert.equal(s.held.size, 0);
  }
});

const PAGE = "circuit breaking text";
const record = {
  id: "src-en-circuit-breaking",
  url: envoy,
  sha256: sha256(PAGE),
  snapshot: { key: sha256(PAGE) },
  license: reviewed,
};
const staged = async (over, missing) => {
  const dir = mkdtempSync(join(tmpdir(), "academy-stage-"));
  const reader = { get: async (key) => (key === missing ? null : key === record.sha256 ? PAGE : "terms") };
  try {
    await stageSource({ record: { ...record, ...over }, store: reader, dir });
    return { files: readdirSync(dir).sort(), error: null };
  } catch (error) {
    return { files: readdirSync(dir), error };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("a staged page travels with every license file, outside the *.md glob", async () => {
  const { files, error } = await staged({});
  assert.equal(error, null);
  assert.deepEqual(files, [
    "src-en-circuit-breaking.LICENSE.txt",
    "src-en-circuit-breaking.NOTICE.txt",
    "src-en-circuit-breaking.md",
  ]);
});

test("nothing is staged when a license is unlisted or unreadable", async () => {
  for (const [over, missing] of [
    [{ license: reviewed.slice(0, 1) }, undefined],
    [{}, reviewed[1].sha256],
  ]) {
    const { files, error } = await staged(over, missing);
    assert.ok(error);
    assert.deepEqual(files, []);
  }
});
