import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isAllowedSourceUrl,
  licenseFilesFor,
  missingLicenses,
  pinnedCommitOf,
} from "../scripts/lib/content-model.mjs";
import { retainLicenses } from "../scripts/capture-source.mjs";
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

test("a record without the reviewed license bytes is reported", () => {
  assert.deepEqual(missingLicenses({ url: envoy, license: reviewed }), []);
  assert.deepEqual(missingLicenses({ url: envoy }), ["LICENSE", "NOTICE"]);
  assert.deepEqual(missingLicenses({ url: envoy, license: reviewed.slice(0, 1) }), ["NOTICE"]);
  const swapped = [reviewed[0], { name: "NOTICE", sha256: reviewed[0].sha256 }];
  assert.deepEqual(missingLicenses({ url: envoy, license: swapped }), ["NOTICE"]);
  const doubled = [...reviewed, swapped[1]];
  assert.deepEqual(missingLicenses({ url: envoy, license: doubled }), ["NOTICE"]);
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
