import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  BUILD_JOB,
  DEPLOY_COMMAND,
  DEPLOY_JOB,
  DEPLOY_STEP,
  SUPERSEDED_STEP,
  VALIDATE_JOB,
  deliveredLine,
  deployStepLog,
  judgeJobs,
  keepsLine,
  outcomeOf,
  servedCommit,
  siteLine,
  sortParts,
  stoppedLine,
  unconfirmedLine,
} from "./delivery-rules.mjs";

const commit = "0123456789abcdef0123456789abcdef01234567";

const UPDATING =
  "i  functions: updating Node.js 22 (2nd Gen) function f(r)...\n";
const FUNCTION_OUT = "✔  functions[f(r)] Successful update operation.\n";
const FUNCTION_SKIPPED = "✔  functions[f(r)] Skipped (No changes detected)\n";
const RELEASING = "i  hosting[s]: releasing new version...\n";
const PAGES_OUT = "✔  hosting[s]: release complete\n";
const ERROR = "\nError: it broke\n";

const OUT = "went out";
const NOT_OUT = "did not go out";
const NOTHING = "nothing to send";
const UNNAMED = "not named";

const succeeded = { name: VALIDATE_JOB, conclusion: "success", steps: [] };
const step = (name, conclusion) => ({
  name,
  conclusion,
  started_at: "2026-12-26T12:08:58Z",
});
const deployJob = (conclusion, ...steps) => ({
  name: DEPLOY_JOB,
  conclusion,
  steps,
});
const built = { name: BUILD_JOB, conclusion: "success", steps: [] };
const judge = (deploy, newest = true) =>
  judgeJobs(succeeded, built, deploy, newest);

test("sorts each part of a stopped deploy by its log", () => {
  for (const [log, functionPart, pages, line] of [
    [null, UNNAMED, UNNAMED, "Uncertain"],
    ["", UNNAMED, UNNAMED, "Uncertain"],
    ["no part is named here\n", UNNAMED, UNNAMED, "Uncertain"],
    [ERROR, NOT_OUT, NOT_OUT, "Not delivered"],
    [FUNCTION_OUT + ERROR, OUT, NOT_OUT, "Partial"],
    [FUNCTION_OUT, OUT, UNNAMED, "Uncertain"],
    [UPDATING + ERROR, UNNAMED, NOT_OUT, "Uncertain"],
    [FUNCTION_SKIPPED + ERROR, NOTHING, NOT_OUT, "Not delivered"],
    [FUNCTION_SKIPPED, NOTHING, UNNAMED, "Uncertain"],
    [FUNCTION_SKIPPED + RELEASING + ERROR, NOTHING, UNNAMED, "Uncertain"],
    [UPDATING + RELEASING + ERROR, UNNAMED, UNNAMED, "Uncertain"],
    [UPDATING + FUNCTION_OUT + RELEASING + PAGES_OUT, OUT, OUT, "Uncertain"],
    // The error line must end the log, apart from its own details.
    [`${ERROR}i  functions: more\n`, UNNAMED, UNNAMED, "Uncertain"],
    [
      `${ERROR}- a detail\n##[error]code 2\n`,
      NOT_OUT,
      NOT_OUT,
      "Not delivered",
    ],
    [
      "\u001b[32m\u001b[1m✔  hosting[s]:\u001b[22m\u001b[39m release complete\n",
      UNNAMED,
      OUT,
      "Uncertain",
    ],
  ]) {
    assert.deepEqual(
      sortParts(log),
      { function: functionPart, pages },
      JSON.stringify(log),
    );
    assert.equal(stoppedLine(log).description.split(":")[0], line);
  }
});

test("takes only the deploy step's output from the job's log", () => {
  const log = readFileSync(
    new URL("fixtures/deploy-job.txt", import.meta.url),
    "utf8",
  );
  const output = deployStepLog(log);
  assert.deepEqual(sortParts(output), { function: OUT, pages: OUT });
  assert.match(output.split("\n")[0], /Deploying to/u);
  assert.doesNotMatch(output, /Post job cleanup|rm -f|GOOGLE_|Error:/u);

  const header = `##[group]Run ${DEPLOY_COMMAND}`;
  assert.equal(deployStepLog(""), null);
  assert.equal(deployStepLog(`${header}\n`), null);
  assert.equal(deployStepLog(log + log), null);
  // A log that ends inside the step still shows what came before.
  assert.equal(deployStepLog(`${header}\n##[endgroup]\na\r\nb`), "a\nb");
});

test("goes by the step that a deploy job reached, whatever the job's label", () => {
  const skip = step(SUPERSEDED_STEP, "success");
  const install = (conclusion) => step("Install dependencies", conclusion);
  const deploy = (conclusion) => step(DEPLOY_STEP, conclusion);
  const cleanUp = step("Remove Functions parameter file", "success");

  for (const label of ["failure", "cancelled", "timed_out"]) {
    for (const ending of ["failure", "cancelled", null]) {
      assert.equal(
        judge(
          deployJob(label, install("success"), skip, deploy(ending), cleanUp),
        ).outcome,
        "stopped",
      );
      const early = judge(
        deployJob(label, install(ending), deploy("skipped"), cleanUp),
      );
      assert.equal(early.outcome, "failed");
      assert.match(
        early.line.description,
        /^Not delivered: failed at Install dependencies; production unchanged by this run$/u,
      );
    }
    // A step after the deploy step does not undo a deploy that finished.
    assert.equal(
      judge(deployJob(label, skip, deploy("success"), step("Post", "failure")))
        .outcome,
      "finished",
    );
  }
});

test("tells a superseded deploy from one that was cancelled", () => {
  const steps = [
    step(SUPERSEDED_STEP, "success"),
    step("Write Functions parameters", "skipped"),
    step(DEPLOY_STEP, "skipped"),
  ];
  assert.equal(judge(deployJob("success", ...steps)).outcome, "superseded");
  assert.equal(
    judge(deployJob("failure", ...steps, step("Post", "failure"))).outcome,
    "superseded",
  );
  const cancelled = judge(deployJob("cancelled", ...steps));
  assert.equal(cancelled.outcome, "failed");
  assert.match(cancelled.line.description, /at Write Functions parameters;/u);

  for (const unstarted of [[], [step("Set up job", "skipped")]]) {
    const waiting = deployJob("cancelled", ...unstarted);
    assert.equal(judge(waiting, true).outcome, "cancelled while waiting");
    assert.equal(judge(waiting, false).outcome, "superseded");
  }
});

test("reads a build that did not succeed as a failed check, however it ended", () => {
  const build = (conclusion, ...steps) => ({
    name: BUILD_JOB,
    conclusion,
    steps,
  });
  const skipped = deployJob("skipped");
  const judged = (job, newest = true) =>
    judgeJobs(succeeded, job, skipped, newest);
  const failedAt = (name) =>
    `Not delivered: failed at ${name}; production unchanged by this run`;

  for (const label of ["failure", "cancelled", "timed_out"]) {
    const stopped = judged(build(label, step("Pack the built files", label)));
    assert.equal(stopped.outcome, "failed");
    assert.equal(
      stopped.line.description,
      failedAt("Pack the built files"),
      label,
    );
  }
  for (const newest of [true, false]) {
    for (const unstarted of [[], [step("Set up job", "skipped")]]) {
      const cancelled = judged(build("cancelled", ...unstarted), newest);
      assert.equal(cancelled.outcome, "failed");
    }
    assert.equal(
      judged(build("cancelled"), newest).line.description,
      failedAt(BUILD_JOB),
    );
  }
  assert.equal(judged(build("skipped")).outcome, "switched off");
  // Deploys switched off after the build had succeeded.
  assert.equal(judged(build("success")).outcome, "switched off");
});

test("names the job where no step shows what failed", () => {
  assert.match(
    judge(deployJob("failure")).line.description,
    /failed at Deploy Firebase production;/u,
  );
  const lost = { name: VALIDATE_JOB, conclusion: "cancelled", steps: [] };
  assert.match(
    judgeJobs(lost, built, deployJob("skipped"), true).line.description,
    /failed at Validate Firebase build;/u,
  );
});

test("keeps every line within the length of a status and readable again", () => {
  const long = judgeJobs(
    {
      conclusion: "failure",
      steps: [step("x".repeat(200), "failure")],
    },
    built,
    deployJob("skipped"),
    true,
  ).line.description;
  assert.equal(long.length, 140);
  assert.match(long, /; production unchanged by this run$/u);

  const other = commit.replaceAll("0", "f");
  const read = { kind: "commit", id: commit };
  for (const { description } of [
    deliveredLine(commit),
    unconfirmedLine(read),
    siteLine(read, other, () => true),
    siteLine(read, other, () => false),
  ]) {
    assert.ok(description.length <= 140);
    assert.equal(servedCommit(description), commit);
  }
  for (const other of [
    { kind: "no reply", reason: "timeout" },
    { kind: "home page" },
    { kind: "other content" },
    { kind: "unverified" },
    { kind: "none" },
  ]) {
    const { description } = unconfirmedLine(other);
    assert.ok(description.length <= 140, description);
    assert.equal(servedCommit(description), undefined);
  }
  const uncertain = stoppedLine(null).description;
  assert.ok(uncertain.length <= 140);
  assert.match(uncertain, /pages: not named$/u);
});

test("leaves a commit's line where a later run cannot change it", () => {
  const delivered = deliveredLine(commit).description;
  const uncertain = stoppedLine(null).description;
  const failed = stoppedLine(ERROR).description;
  for (const [present, outcome, keeps] of [
    [undefined, "superseded", false],
    [delivered, "finished", true],
    [delivered, "failed", true],
    [uncertain, "finished", false],
    [uncertain, "stopped", true],
    [uncertain, "cancelled while waiting", true],
    [failed, "failed", false],
    [failed, "superseded", true],
    [failed, "switched off", true],
  ]) {
    assert.equal(keepsLine(present, outcome), keeps, `${present}, ${outcome}`);
  }
});

test("tells the outcome of the run that wrote a line", () => {
  const superseded = deployJob("success", step(SUPERSEDED_STEP, "success"));
  for (const [{ description }, outcome] of [
    [deliveredLine(commit), "finished"],
    [unconfirmedLine({ kind: "none" }), "finished"],
    [stoppedLine(null), "failed"],
    [judge(deployJob("skipped")).line, "switched off"],
    [judge(superseded).line, "superseded"],
    [judge(deployJob("failure", step("x", "failure"))).line, "failed"],
  ]) {
    assert.equal(outcomeOf(description), outcome, description);
  }
});

test("names the jobs, steps, and command that the workflow has", () => {
  const workflow = readFileSync(
    new URL("../../.github/workflows/firebase-deploy.yml", import.meta.url),
    "utf8",
  );
  for (const name of [VALIDATE_JOB, DEPLOY_JOB, SUPERSEDED_STEP, DEPLOY_STEP]) {
    assert.equal(workflow.split(`name: ${name}\n`).length, 2, name);
  }
  // GitHub heads a step's log with the first line of its command.
  assert.ok(workflow.includes(`\n        run:\n          ${DEPLOY_COMMAND}`));
});
