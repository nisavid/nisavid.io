/**
 * The rules that turn one deployment run into its record line. They are those of
 * https://github.com/nisavid/pipelines/blob/3cf29d8272644d98c00b946bae586092eb3268eb/docs/delivery/nisavid-io/plan.md
 * and nothing here reads or writes anything itself.
 */

export const VALIDATE_JOB = "Validate Firebase build";
export const BUILD_JOB = "Build production site";
export const DEPLOY_JOB = "Deploy Firebase production";
export const SUPERSEDED_STEP = "Skip commits superseded on main";
export const DEPLOY_STEP = "Deploy Hosting and Functions";
export const DEPLOY_COMMAND = "pnpm exec firebase deploy ";

const OUT = "went out";
const NOTHING = "nothing to send";
const NOT_OUT = "did not go out";
const NOT_NAMED = "not named";

const UNCERTAIN = "Uncertain: not claimed as delivered";
const DEPLOY_FINISHED = "its deploy finished";
const SWITCHED_OFF =
  "Not delivered: its deploy was skipped while deploys were switched off";
const SUPERSEDED = "Not delivered by this run: a newer commit carries it";
const DESCRIPTION_LIMIT = 140; // GitHub refuses a longer status description.

/**
 * A record line, as its commit status shows it.
 * @typedef {object} Line
 * @property {"success" | "pending" | "failure"} state - The color of the commit status.
 * @property {string} description - The line's text.
 */

/**
 * Build a record line.
 * @param {Line["state"]} state - The color of the commit status.
 * @param {string} description - The line's text.
 * @returns {Line} The line.
 */
export function statusLine(state, description) {
  return { state, description };
}

/**
 * The line of a commit that the site serves, by itself or through a later one.
 * @param {string} served - The commit that the site serves.
 * @returns {Line} The Delivered line.
 */
export function deliveredLine(served) {
  return statusLine("success", `Delivered: the site serves ${served}`);
}

/**
 * Say what the run's own check did.
 * @param {object} read - The last read of the check.
 * @returns {string} The words that follow "the run's own check".
 */
function describeCheck(read) {
  switch (read.kind) {
    case "commit":
      return `read commit ${read.id}`;
    case "no reply":
      return `got no usable reply (${read.reason})`;
    case "home page":
      return "got the home page";
    case "unverified":
      return "could not look up in git the commit it read";
    case "none":
      return "could not run";
    default:
      return "got content that is not one commit id";
  }
}

/**
 * The line of a deploy that finished and that the run's own check did not confirm.
 * @param {object} read - The last read of the check, or one of kind "none" if it did not run.
 * @returns {Line} The Uncertain line.
 */
export function unconfirmedLine(read) {
  return statusLine(
    "pending",
    `${UNCERTAIN}; ${DEPLOY_FINISHED}, but the run's own check ${describeCheck(read)}`,
  );
}

/**
 * The site status that a read gives.
 * @param {object} read - The read.
 * @param {string | undefined} last - The last recorded delivery before the read, if any.
 * @param {(id: string, sha: string) => boolean} contains - Whether git history has sha in id.
 * @returns {Line | undefined} The status, or undefined if the read gives none.
 */
export function siteLine(read, last, contains) {
  if (read.kind === "home page" && last) {
    return statusLine("failure", "no revision file");
  }
  if (read.kind !== "commit") return undefined;
  return !last || contains(read.id, last)
    ? statusLine("success", `the site serves ${read.id}`)
    : statusLine(
        "failure",
        `Differs: the site serves ${read.id}, last recorded delivery was ${last}`,
      );
}

/**
 * The line of a run that sent nothing to production.
 * @param {string} step - The step at which the run failed.
 * @returns {Line} The Failed line.
 */
function failedLine(step) {
  const unchanged = "; production unchanged by this run";
  const failed = `Not delivered: failed at ${step}`;
  return statusLine(
    "failure",
    failed.slice(0, DESCRIPTION_LIMIT - unchanged.length) + unchanged,
  );
}

/**
 * What is known of a commit from the text of its record line.
 * @param {string} description - The text of the commit's `delivery/change` status.
 * @returns {{delivered: boolean, uncertain: boolean, finished: boolean}} Whether the line is
 * Delivered or Uncertain, and whether an uncertain line says that the commit's own deploy finished.
 */
export function parseLine(description) {
  return {
    delivered: description.startsWith("Delivered:"),
    uncertain: description.startsWith("Uncertain:"),
    finished: description.includes(DEPLOY_FINISHED),
  };
}

/**
 * The commit that a read of the site named, from the text of any status written for that read.
 * @param {string} description - The text of the status.
 * @returns {string | undefined} The commit, if the text names one.
 */
export function servedCommit(description) {
  return /(?:the site serves|own check read commit) ([0-9a-f]{40})/u.exec(
    description,
  )?.[1];
}

/**
 * Whether a step ended well, never ran, or stopped in any other way.
 * @param {object} step - A step from the workflow jobs API.
 * @returns {"succeeded" | "did not run" | "stopped"} How the step ended.
 */
function stepResult(step) {
  if (step.conclusion === "success") return "succeeded";
  const ran = step.conclusion ?? step.started_at;
  return !ran || step.conclusion === "skipped" ? "did not run" : "stopped";
}

/**
 * Judge a run by its jobs, as far as they alone decide.
 * @param {object} validate - The validation job from the workflow jobs API.
 * @param {object} build - The build job from the same API.
 * @param {object} deploy - The deploy job from the same API.
 * @param {boolean} newest - Whether the run's commit is the head of main.
 * @returns {{outcome: "failed" | "switched off" | "superseded" | "cancelled while waiting", line: Line}
 * | {outcome: "stopped"}
 * | {outcome: "finished", finishedAt: string}} The outcome, with its line where the jobs decide it.
 */
export function judgeJobs(validate, build, deploy, newest) {
  const stoppedStep = (steps) =>
    steps.find((step) => stepResult(step) === "stopped");
  const superseded = {
    outcome: "superseded",
    line: statusLine("failure", SUPERSEDED),
  };
  const failed = (step, job) => ({
    outcome: "failed",
    line: failedLine((step ?? job).name),
  });

  if (validate.conclusion !== "success") {
    return failed(stoppedStep(validate.steps), validate);
  }
  const switchedOff = {
    outcome: "switched off",
    line: statusLine("failure", SWITCHED_OFF),
  };
  // The build is outside the deploy's concurrency group, so a build that did not
  // succeed is a failed check however it ended, cancellation included.
  if (build.conclusion === "skipped") return switchedOff;
  if (build.conclusion !== "success") {
    return failed(stoppedStep(build.steps), build);
  }
  // Deploys can be switched off between the build and the deploy.
  if (deploy.conclusion === "skipped") return switchedOff;
  const { steps } = deploy;
  const cancelled = deploy.conclusion === "cancelled";
  if (
    cancelled &&
    steps.every((candidate) => stepResult(candidate) === "did not run")
  ) {
    return newest
      ? {
          outcome: "cancelled while waiting",
          line: statusLine("failure", "Not delivered: cancelled while waiting"),
        }
      : superseded;
  }
  const index = steps.findIndex(({ name }) => name === DEPLOY_STEP);
  const step = steps[index];
  if (step && stepResult(step) === "succeeded") {
    return { outcome: "finished", finishedAt: step.completed_at };
  }
  if (step && stepResult(step) === "stopped") return { outcome: "stopped" };

  const earlier = step ? steps.slice(0, index) : steps;
  const stopped = stoppedStep(earlier);
  const skipped = earlier.some(
    (candidate) =>
      candidate.name === SUPERSEDED_STEP &&
      stepResult(candidate) === "succeeded",
  );
  // Nothing can fail between that step and the skipped ones, but a cancellation can fall there.
  if (skipped && !stopped && !cancelled) return superseded;
  return failed(
    stopped ??
      steps.find((candidate) => stepResult(candidate) === "did not run"),
    deploy,
  );
}

/**
 * Take the deploy step's own output from the log of the deploy job.
 * @param {string} jobLog - The job's log, as GitHub serves it.
 * @returns {string | null} The output, or null where the log does not show that step exactly once.
 */
export function deployStepLog(jobLog) {
  const lines = jobLog
    .split(/\r?\n/u)
    .map((line) => line.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z ?/u, ""));
  const header = `##[group]Run ${DEPLOY_COMMAND}`;
  const start = lines.findIndex((line) => line.startsWith(header));
  const output = lines.indexOf("##[endgroup]", start) + 1;
  if (
    start < 0 ||
    output === 0 ||
    lines.slice(start + 1).some((line) => line.startsWith(header))
  ) {
    return null;
  }
  const end = lines.findIndex(
    (line, index) =>
      index >= output &&
      (line.startsWith("##[group]Run ") || line === "Post job cleanup."),
  );
  return lines.slice(output, end < 0 ? undefined : end).join("\n");
}

/**
 * Sort each part of a stopped deploy by what the deploy tool logged.
 * @param {string | null} log - The deploy step's output, or null if it cannot be read.
 * @returns {Record<"function" | "pages", string>} What the log shows for each part.
 */
export function sortParts(log) {
  const lines = (log ?? "")
    .split("\n")
    // eslint-disable-next-line no-control-regex -- The tool colors its output.
    .map((line) => line.replace(/\u001b\[[0-9;]*m/gu, "").trim());
  // The tool ended with its own error line if it logged no progress after it.
  const error = lines.findLastIndex((line) => line.startsWith("Error:"));
  const ended =
    error >= 0 &&
    !lines.slice(error).some((line) => /^(?:i|✔|===)\s/u.test(line));

  const part = (out, nothing, begun) => {
    const seen = (pattern) => lines.some((line) => pattern.test(line));
    if (seen(out)) return OUT;
    if (seen(nothing)) return NOTHING;
    return ended && !seen(begun) ? NOT_OUT : NOT_NAMED;
  };
  return {
    function: part(
      /functions\[.+\] Successful /u,
      /functions\[.+\] Skipped /u,
      /functions: (?:updating|creating) /u,
    ),
    pages: part(
      /hosting\[.+\]: release complete/u,
      /hosting\[.+\]: Skipped /u,
      /hosting\[.+\]: releasing new version/u,
    ),
  };
}

/**
 * The line of a deploy whose step stopped.
 * @param {string | null} log - The deploy step's output, or null if it cannot be read.
 * @returns {Line} The Failed, Partial, or Uncertain line.
 */
export function stoppedLine(log) {
  const parts = sortParts(log);
  const names = Object.keys(parts);
  const out = names.find((name) => parts[name] === OUT);
  const notOut = names.find((name) => parts[name] === NOT_OUT);
  const allNamed = !names.some((name) => parts[name] === NOT_NAMED);
  if (allNamed && !out) return failedLine(DEPLOY_STEP);
  if (allNamed && notOut) {
    return statusLine(
      "failure",
      `Partial: ${out} released, ${notOut} not, for this commit`,
    );
  }
  const shown = names.map((name) => `${name}: ${parts[name]}`).join(", ");
  return statusLine(
    "pending",
    `${UNCERTAIN}; its deploy stopped, and its log shows ${shown}`,
  );
}

/**
 * The outcome of the run that wrote a line, as closely as {@link keepsLine} needs it.
 * @param {string} description - The line's text.
 * @returns {string} The outcome. Any run that neither finished its deploy nor was skipped counts
 * as "failed".
 */
export function outcomeOf(description) {
  if (description === SWITCHED_OFF) return "switched off";
  if (description === SUPERSEDED) return "superseded";
  const { delivered, finished } = parseLine(description);
  return delivered || finished ? "finished" : "failed";
}

/**
 * Whether a run's own line leaves the commit's line as it is.
 * @param {string | undefined} present - The commit's line, or its newest Delivered line if it has any.
 * @param {string} outcome - The outcome of the run.
 * @returns {boolean} True if the run's line belongs in the run's summary only.
 */
export function keepsLine(present, outcome) {
  if (present === undefined) return false;
  if (outcome === "switched off" || outcome === "superseded") return true;
  const { delivered, uncertain } = parseLine(present);
  return delivered || (uncertain && outcome !== "finished");
}
