import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  DEPLOY_JOB,
  VALIDATE_JOB,
  deliveredLine,
  deployStepLog,
  judgeJobs,
  keepsLine,
  parseLine,
  servedCommit,
  statusLine,
  stoppedLine,
  unconfirmedLine,
} from "./delivery-rules.mjs";

const SITE = "https://nisavid.io";
const WORKFLOW = "firebase-deploy.yml";
const CHANGE = "delivery/change";
const LAG = "delivery/lag";
const SITE_STATUS = "delivery/site";
const RUN_ACCOUNT = "github-actions[bot]";

const CHECK_LIMIT = 5 * 60 * 1000;
const CHECK_INTERVAL = 10 * 1000;
const READ_TIMEOUT = 10 * 1000;

/**
 * Read the revision file once. Only the content of the reply counts, never its status.
 * @param {(url: string) => Promise<Buffer>} get - Gets the whole body at a URL.
 * @returns {Promise<{kind: "commit", id: string} | {kind: "no reply", reason: string}
 * | {kind: "home page" | "other content"}>} What the site served.
 */
export async function readRevision(get) {
  const fresh = () => `?read=${randomUUID()}`;
  let body;
  try {
    body = await get(`${SITE}/revision.txt${fresh()}`);
  } catch (error) {
    const reason = error.name === "TimeoutError" ? "timeout" : "error";
    return { kind: "no reply", reason };
  }
  const text = body.toString("latin1");
  if (/^[0-9a-f]{40}\n?$/u.test(text)) {
    return { kind: "commit", id: text.slice(0, 40) };
  }
  const home = await get(`${SITE}/${fresh()}`).catch(() => null);
  return { kind: home?.equals(body) ? "home page" : "other content" };
}

/**
 * Read the site until it serves a commit that contains the deployed one, for up to five minutes.
 * @param {string} sha - The deployed commit.
 * @param {object} deps - What {@link recordRun} works with.
 * @returns {Promise<object>} The last read, with its time, whether it confirms the deploy, and
 * the time at which the check first `saw` each commit.
 */
async function checkSite(sha, deps) {
  const { get, git, now, sleep } = deps;
  const saw = new Map();
  const deadline = now() + CHECK_LIMIT;
  for (;;) {
    let read = { ...(await readRevision(get)), at: now(), saw };
    if (read.kind === "commit") {
      if (!saw.has(read.id)) saw.set(read.id, read.at);
      const fetched = git.fetchMain();
      if (git.contains(read.id, sha)) return { ...read, confirms: true };
      // Without a fetch, an unknown commit may be a newer one, so the read shows nothing.
      if (!fetched && !git.knows(read.id))
        read = { ...read, kind: "unverified", id: undefined };
    }
    if (now() + CHECK_INTERVAL > deadline) return read;
    await sleep(CHECK_INTERVAL);
  }
}

/**
 * Say what the run's own check did, for the Uncertain line.
 * @param {object} read - The read, from {@link checkSite}.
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
 * The delivery statuses of the commits on main, and the writes that keep to the plan's order.
 */
class Records {
  #github;
  #runUrl;
  #contains;
  #statuses = new Map();

  constructor(main, tracked, { github, runUrl, contains }) {
    this.main = main;
    this.#github = github;
    this.#runUrl = runUrl;
    this.#contains = contains;
    // A tracked commit starts with the newest status of each context, without an id.
    for (const [sha, statuses] of tracked) this.#statuses.set(sha, statuses);
  }

  /**
   * What the statuses known so far say of a commit.
   * @param {string} sha - The commit.
   * @returns {object | undefined} Its record, or undefined if the commit has no record line.
   */
  of(sha) {
    const statuses = this.#statuses.get(sha) ?? [];
    const changes = statuses.filter(({ context }) => context === CHANGE);
    if (changes.length === 0) return undefined;
    const delivered = changes.find(
      ({ description }) => parseLine(description).delivered,
    );
    const newest = delivered ?? changes[0];
    const lag = statuses.find(({ context }) => context === LAG);
    return {
      ...parseLine(newest.description),
      line: newest.description,
      buried: delivered !== undefined && delivered !== changes[0],
      lag: lag?.description,
    };
  }

  /**
   * Whether no run can change a commit's record any more: it has its lag, and its line agrees.
   * A lag that is not marked "carried" was written under a Delivered line, so another line on top
   * of it has buried that one.
   * @param {string} sha - The commit.
   * @returns {boolean} True if the commit needs no further look.
   */
  isClosed(sha) {
    const { lag, delivered, uncertain } = this.of(sha);
    return (
      lag !== undefined &&
      (delivered || (!uncertain && lag.includes("carried")))
    );
  }

  // The commits that have a record line, oldest first.
  get recorded() {
    return this.main.filter((sha) => this.of(sha));
  }

  // The last recorded delivery: the newest commit on main that is recorded as delivered.
  get lastDelivery() {
    return this.main.findLast((sha) => this.of(sha)?.delivered);
  }

  /**
   * Find the first later commit that delivered this one. Git history alone decides.
   * @param {string} sha - The commit.
   * @returns {string | undefined} The later commit, if there is one.
   */
  carrierOf(sha) {
    return this.main
      .slice(this.main.indexOf(sha) + 1)
      .find((later) => this.of(later)?.delivered && this.#contains(later, sha));
  }

  /**
   * Read all statuses of a commit again. A status already seen stays, even if the reply lacks it.
   * @param {string} sha - The commit.
   * @returns {Promise<object[]>} The statuses, newest first.
   */
  async reload(sha) {
    return this.#merge(sha, await this.#github.statuses(sha));
  }

  #merge(sha, statuses) {
    const seen = this.#statuses.get(sha) ?? [];
    const all = [...statuses, ...seen.filter(({ id }) => id !== undefined)];
    const byId = new Map(all.map((status) => [status.id, status]));
    const merged = [...byId.values()].sort((a, b) => b.id - a.id);
    this.#statuses.set(sha, merged);
    return merged;
  }

  /**
   * Write one commit status.
   * @param {string} sha - The commit.
   * @param {string} context - The status's context.
   * @param {import("./delivery-rules.mjs").Line} line - Its color and text.
   */
  async write(sha, context, line) {
    const status = { ...line, context, target_url: this.#runUrl };
    this.#merge(sha, [await this.#github.createStatus(sha, status)]);
  }

  /**
   * Write a record line, unless the commit is already recorded as delivered. Record jobs can
   * overlap, so all of the commit's lines are looked at just before and just after.
   * @param {string} sha - The commit.
   * @param {import("./delivery-rules.mjs").Line} line - The line.
   * @returns {Promise<boolean>} Whether the line was written.
   */
  async writeLine(sha, line) {
    await this.reload(sha);
    const write = !this.of(sha)?.delivered;
    if (write) {
      await this.write(sha, CHANGE, line);
      await this.reload(sha);
    }
    await this.unbury(sha);
    return write;
  }

  /**
   * Write a commit's newest Delivered line again if another line stands above it.
   * @param {string} sha - The commit.
   */
  async unbury(sha) {
    const { buried, line } = this.of(sha);
    if (buried) await this.write(sha, CHANGE, statusLine("success", line));
  }

  /**
   * Find the first read that showed the site serving a commit. The statuses hold every read that
   * was recorded: on the commits it settled, and on the last recorded delivery of its time.
   * @param {string} sha - The commit.
   * @returns {Promise<{at: number, own: boolean} | undefined>} The time of the read, and whether
   * a run's own check made it.
   */
  async firstServed(sha) {
    const index = this.main.indexOf(sha);
    const before = this.main.findLastIndex(
      (commit, position) =>
        position < index && this.of(commit)?.delivered && this.isClosed(commit),
    );
    const reads = [];
    for (const commit of this.main.slice(Math.max(before, 0))) {
      if (!this.of(commit)) continue;
      for (const status of await this.reload(commit)) {
        const served = servedCommit(status.description);
        if (served && this.#contains(served, sha)) {
          reads.push({
            at: Date.parse(status.created_at),
            own: status.creator?.login === RUN_ACCOUNT,
          });
        }
      }
    }
    return reads.sort((a, b) => a.at - b.at)[0];
  }
}

/**
 * Settle earlier commits as delivered, and write again any Delivered line that is buried.
 * No commit is settled as not delivered: the site may not serve the new file yet.
 * @param {Records} records - The records.
 * @param {string | undefined} served - The commit that the run's own check read, if any.
 * @param {(id: string, sha: string) => boolean} contains - Whether git history has sha in id.
 * @returns {Promise<string[]>} The commits settled.
 */
async function settle(records, served, contains) {
  const settled = [];
  for (const sha of records.recorded.toReversed()) {
    if (!records.isClosed(sha)) await records.reload(sha);
    await records.unbury(sha);
    const { uncertain, finished } = records.of(sha);
    if (!uncertain) continue;
    // A later recorded delivery comes before the read, and gives the commit its own words.
    const carrier = records.carrierOf(sha);
    const delivery =
      carrier !== undefined
        ? records.of(carrier).line
        : finished && served && contains(served, sha)
          ? deliveredLine(served).description
          : undefined;
    if (
      delivery &&
      (await records.writeLine(sha, statusLine("success", delivery)))
    ) {
      settled.push(sha);
    }
  }
  return settled;
}

/**
 * Write the lag of each change that now counts as delivered and has none.
 * @param {Records} records - The records.
 * @param {Map<string, number>} saw - When the run's own check first saw each commit.
 * @param {object} deps - What {@link recordRun} works with.
 * @returns {Promise<string[]>} One sentence for each lag written or not known.
 */
async function writeLags(records, saw, deps) {
  const { github, git } = deps;
  const notes = [];
  for (const sha of records.recorded) {
    const { delivered, lag } = records.of(sha);
    if (lag || (!delivered && !records.carrierOf(sha))) continue;
    let first = await records.firstServed(sha);
    if (records.of(sha).lag) continue; // another job wrote it meanwhile
    for (const [id, at] of saw) {
      if ((!first || at < first.at) && git.contains(id, sha)) {
        first = { at, own: true };
      }
    }
    const start = await github.landedAt(sha);
    if (!first || start === undefined) {
      notes.push(`The lag of ${sha} is not known, so none is recorded.`);
      continue;
    }
    const seconds = Math.max(0, Math.round((first.at - start) / 1000));
    const text =
      `${Math.floor(seconds / 60)} min ${seconds % 60} s, ended by ` +
      (first.own ? "a run's own check" : "a later read") +
      (delivered ? "" : "; carried");
    await records.write(sha, LAG, statusLine("success", text));
    notes.push(`Lag of ${sha}: ${text}.`);
  }
  return notes;
}

/**
 * The status that the run's own read gives the site.
 * @param {object} read - The read.
 * @param {string | undefined} last - The last recorded delivery before that read.
 * @param {(id: string, sha: string) => boolean} contains - Whether git history has sha in id.
 * @returns {import("./delivery-rules.mjs").Line | undefined} The status, or undefined for none.
 */
function siteLine(read, last, contains) {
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
 * Write the records of one run on main, after its validation and deploy jobs have ended.
 * @param {object} deps - What the job works with.
 * @param {string} deps.sha - The run's commit.
 * @param {string} deps.runUrl - The address of the run, whose summary holds the detail.
 * @param {object} deps.github - The GitHub client, from {@link githubClient}.
 * @param {object} deps.git - The repository, from {@link gitRepository}.
 * @param {(url: string) => Promise<Buffer>} deps.get - Gets the whole body at a URL.
 * @param {() => number} deps.now - The time in milliseconds.
 * @param {(ms: number) => Promise<void>} deps.sleep - Waits.
 * @param {(text: string) => void} deps.say - Adds a paragraph to the run's summary.
 */
export async function recordRun(deps) {
  const { sha, runUrl, github, git, say } = deps;
  const contains = git.contains;
  git.fetchMain(); // If this fails, the main that the job checked out stands.

  const { validate, deploy } = await github.jobs();
  const judged = judgeJobs(validate, deploy, git.main().at(-1) === sha);
  let { line } = judged;
  let read = { kind: "none", saw: new Map() };
  if (judged.outcome === "stopped") {
    const log = await github.jobLog(deploy.id);
    line = stoppedLine(log === null ? null : deployStepLog(log));
  } else if (judged.outcome === "finished") {
    try {
      read = await checkSite(sha, deps);
    } catch (error) {
      console.error(error);
    }
    line = read.confirms
      ? deliveredLine(read.id)
      : unconfirmedLine(describeCheck(read));
  }
  say(`**${line.description}**`);
  if (read.confirms) {
    const seconds = Math.round(
      (read.at - Date.parse(judged.finishedAt)) / 1000,
    );
    say(`First correct read: ${seconds} s after the deploy step ended.`);
  }

  const main = git.main();
  const tracked = await github.trackedCommits(main.at(-1));
  const records = new Records(main, tracked, { github, runUrl, contains });
  await records.reload(sha);
  const lastBefore = records.lastDelivery;

  if (
    keepsLine(records.of(sha)?.line, judged.outcome) ||
    !(await records.writeLine(sha, line))
  ) {
    say(`The commit keeps its earlier line: ${records.of(sha).line}`);
  }
  for (const settled of await settle(records, read.id, contains)) {
    say(`Settled as delivered: ${settled}.`);
  }
  for (const note of await writeLags(records, read.saw, deps)) say(note);

  const site = siteLine(read, lastBefore, contains);
  if (site && records.lastDelivery) {
    await records.write(records.lastDelivery, SITE_STATUS, site);
    say(`Site: ${site.description}.`);
  }
}

/**
 * The commits of main in a local clone.
 * @param {string} cwd - The clone.
 * @returns {object} The operations that {@link recordRun} needs.
 */
export function gitRepository(cwd) {
  const main = "refs/remotes/origin/main";
  const git = (...args) =>
    spawnSync("git", args, { cwd, encoding: "utf8", timeout: 60 * 1000 });
  const repository = {
    // Whether main could be fetched.
    fetchMain: () =>
      git("fetch", "--quiet", "--no-tags", "origin", `+refs/heads/main:${main}`)
        .status === 0,
    // The commits as they landed on main, oldest first.
    main() {
      const { status, stdout, stderr } = git(
        "rev-list",
        "--first-parent",
        "--reverse",
        main,
      );
      if (status !== 0) throw new Error(`Could not list main: ${stderr}`);
      return stdout.trim().split("\n");
    },
    knows: (id) => git("cat-file", "-e", `${id}^{commit}`).status === 0,
    // Whether sha is in the history of id. An unknown id contains nothing.
    contains(id, sha) {
      if (id === sha) return true;
      if (!repository.knows(id)) return false;
      const { status, stderr } = git("merge-base", "--is-ancestor", sha, id);
      if (status !== 0 && status !== 1) {
        throw new Error(`Could not compare ${sha} with ${id}: ${stderr}`);
      }
      return status === 0;
    },
  };
  return repository;
}

/**
 * The parts of the GitHub API that the job uses.
 * @param {object} env - The job's environment.
 * @param {(ms: number) => Promise<void>} sleep - Waits.
 * @param {typeof fetch} request - Sends a request.
 * @returns {object} The operations that {@link recordRun} needs.
 */
export function githubClient(env, sleep, request = fetch) {
  const repository = `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}`;

  const send = async (url, body, retried = []) => {
    for (let attempt = 1; ; attempt += 1) {
      let failure;
      try {
        const response = await request(url, {
          method: body ? "POST" : "GET",
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${env.GITHUB_TOKEN}`,
            "X-GitHub-Api-Version": "2022-11-28",
          },
          body: body && JSON.stringify(body),
          signal: AbortSignal.timeout(30 * 1000),
        });
        const text = await response.text();
        if (response.ok) return text;
        failure = new Error(`${url}: HTTP ${response.status}: ${text}`);
        failure.final =
          response.status < 500 && ![429, ...retried].includes(response.status);
      } catch (error) {
        failure = error;
      }
      if (failure.final || attempt === 5) throw failure;
      await sleep(1000 * 2 ** attempt);
    }
  };
  const json = async (...args) => JSON.parse(await send(...args));
  const pages = async (url, items = (page) => page) => {
    const all = [];
    for (let page = 1; ; page += 1) {
      const found = items(await json(`${url}per_page=100&page=${page}`));
      all.push(...found);
      if (found.length < 100) return all;
    }
  };

  const deliveryStatuses = (statuses) =>
    statuses
      .filter(({ context }) => context.startsWith("delivery/"))
      .map((status) => ({ ...status, description: status.description ?? "" }));

  return {
    // The run's validation and deploy jobs, once both have ended.
    async jobs() {
      const url = `${repository}/actions/runs/${env.GITHUB_RUN_ID}/jobs?filter=all&`;
      for (let attempt = 1; attempt <= 12; attempt += 1) {
        const all = await pages(url, ({ jobs }) => jobs);
        // A run started again for some of its jobs can list the others under an earlier attempt.
        const newest = (name) =>
          all
            .filter((job) => job.name === name)
            .sort((a, b) => b.run_attempt - a.run_attempt)[0];
        const validate = newest(VALIDATE_JOB);
        const deploy = newest(DEPLOY_JOB);
        if (validate?.conclusion && deploy?.conclusion) {
          return { validate, deploy };
        }
        await sleep(5 * 1000);
      }
      throw new Error("The run's validation and deploy jobs have not ended.");
    },

    // The job's log, or null if GitHub does not serve it.
    async jobLog(id) {
      try {
        // The log can be missing for a moment after its job has ended.
        return await send(`${repository}/actions/jobs/${id}/logs`, null, [404]);
      } catch (error) {
        console.error(error);
        return null;
      }
    },

    // All delivery statuses of a commit.
    statuses: async (sha) =>
      deliveryStatuses(await pages(`${repository}/commits/${sha}/statuses?`)),

    // The new status.
    createStatus: (sha, status) =>
      json(`${repository}/statuses/${sha}`, status),

    /**
     * Find the commits that have delivery records, with one request for every 100 commits.
     * @param {string} head - The head of main.
     * @returns {Promise<Map<string, object[]>>} The newest status of each context, by commit.
     */
    async trackedCommits(head) {
      const query = `query($owner: String!, $name: String!, $head: GitObjectID!, $after: String) {
        repository(owner: $owner, name: $name) { object(oid: $head) { ... on Commit {
          history(first: 100, after: $after) {
            pageInfo { hasNextPage endCursor }
            nodes { oid status { contexts { context description } } }
          }
        } } }
      }`;
      const [owner, name] = env.GITHUB_REPOSITORY.split("/");
      const tracked = new Map();
      for (let after = null; ;) {
        const reply = await json(env.GITHUB_GRAPHQL_URL, {
          query,
          variables: { owner, name, head, after },
        });
        if (reply.errors) throw new Error(JSON.stringify(reply.errors));
        const { nodes, pageInfo } = reply.data.repository.object.history;
        for (const { oid, status } of nodes) {
          const contexts = deliveryStatuses(status?.contexts ?? []);
          if (contexts.length > 0) tracked.set(oid, contexts);
        }
        if (!pageInfo.hasNextPage) return tracked;
        after = pageInfo.endCursor;
      }
    },

    /**
     * When a commit landed on main: the merge of its pull request, or the push that brought it.
     * @param {string} sha - The commit.
     * @returns {Promise<number | undefined>} The time in milliseconds, if GitHub has it.
     */
    async landedAt(sha) {
      const pulls = await pages(`${repository}/commits/${sha}/pulls?`);
      const merged = pulls.find(
        (pull) =>
          pull.merged_at &&
          pull.merge_commit_sha === sha &&
          pull.base.ref === "main",
      );
      if (merged) return Date.parse(merged.merged_at);
      const runs = await pages(
        `${repository}/actions/workflows/${WORKFLOW}/runs?event=push&branch=main&head_sha=${sha}&`,
        ({ workflow_runs }) => workflow_runs,
      );
      const starts = runs.map(({ created_at }) => Date.parse(created_at));
      return starts.length > 0 ? Math.min(...starts) : undefined;
    },
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { env } = process;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const run = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  appendFileSync(env.GITHUB_STEP_SUMMARY, "### Delivery record\n\n");
  await recordRun({
    sha: env.GITHUB_SHA,
    runUrl: `${run}/attempts/${env.GITHUB_RUN_ATTEMPT}`,
    github: githubClient(env, sleep),
    git: gitRepository(fileURLToPath(new URL("../../", import.meta.url))),
    async get(url) {
      const signal = AbortSignal.timeout(READ_TIMEOUT);
      return Buffer.from(await (await fetch(url, { signal })).arrayBuffer());
    },
    now: Date.now,
    sleep,
    say(text) {
      console.log(text);
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n\n`);
    },
  });
}
