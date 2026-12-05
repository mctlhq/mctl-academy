// The server side of a signed-in Progress view with the web study plan (#712),
// against server/app.mjs booted in this environment: the sign-in options, then
// the learner's attempts, then a control request to a path that does not
// exist, which is logged, so that a capture that records nothing would show.
// Prints every answer with the api_response lines written while it was served,
// on one line prefixed "STUDY_PLAN_FLOW_JSON=".
//
// Needs the DATABASE_URL of a migrated database it may write to: it stores one
// synthetic learner with a session.
import "./client-dist-fixture.mjs";
import { randomUUID } from "node:crypto";

const written = [];
console.log = (...args) => written.push(args.join(" "));
const { app } = await import("../../server/app.mjs");
const { authedCookie } = await import("./auth-test-helper.mjs");
const cookie = await authedCookie({ githubLogin: `plan-flow-${randomUUID()}` });

async function ask(path, headers = {}) {
  const from = written.length;
  const res = await app.request(path, { headers });
  const body = await res.text();
  const logged = written.slice(from).filter((line) => line.includes('"api_response"'));
  return { path, status: res.status, body, logged };
}

const answers = [
  await ask("/api/sign-in-options", { cookie }),
  await ask("/api/attempts", { cookie }),
  await ask("/api/study-plan-control"),
];
process.stdout.write(`\nSTUDY_PLAN_FLOW_JSON=${JSON.stringify(answers)}\n`, () => process.exit(0));
