import { test } from "node:test";
import assert from "node:assert/strict";
import { isAllowedSourceUrl, pinnedCommitOf } from "../scripts/lib/content-model.mjs";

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

test("Temporal capture stops before credentials, network or storage", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const cli = fileURLToPath(new URL("../scripts/capture-source.mjs", import.meta.url));
  for (const url of [activity, workflow]) {
    const result = spawnSync(
      process.execPath,
      [cli, url, "--id", "src-ands-test", "--objective", "domain-2/ands-lost-ack-trace"],
      {
        env: {},
        encoding: "utf8",
        timeout: 10000,
      },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Temporal capture held pending MIT notice retention/);
  }
});
