import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  BUILD_JOB,
  DEPLOY_JOB,
  VALIDATE_JOB,
  deliveredLine,
  deployStepLog,
  judgeJobs,
  keepsLine,
  outcomeOf,
  parseLine,
  servedCommit,
  siteLine,
  statusLine,
  stoppedLine,
  unconfirmedLine,
} from "./delivery-rules.mjs";

const SITE = "https://nisavid.io";
const WORKFLOW = "firebase-deploy.yml";
const DELIVERY_PREFIX = "delivery/";
const CHANGE = "delivery/change";
const LAG = "delivery/lag";
const SITE_STATUS = "delivery/site";
const RUN_ACCOUNT = "github-actions[bot]";
const RUN_BOT = "github-actions"; // GraphQL drops the "[bot]" suffix from bot logins.

const isDeliveryContext = (context) =>
  typeof context === "string" &&
  context.toLowerCase().startsWith(DELIVERY_PREFIX);
const plainlyOther = (context) =>
  typeof context === "string" &&
  /^[\x21-\x7e]+$/u.test(context) &&
  !context.toLowerCase().startsWith(DELIVERY_PREFIX);
const sameContext = (context, wanted) =>
  typeof context === "string" && context.toLowerCase() === wanted;

const CHECK_LIMIT = 5 * 60 * 1000;
const CHECK_INTERVAL = 10 * 1000;
const READ_TIMEOUT = 10 * 1000;
const LIMIT_WAIT = 5 * 60 * 1000; // What the job's time leaves for GitHub's rate limits.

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
 * @param {Map<string, number>} saw - Takes in when the check first saw each commit, also where
 * the check then breaks down.
 * @param {object} deps - What {@link recordRun} works with.
 * @returns {Promise<object>} The last read, with its time and whether it confirms the deploy.
 */
async function checkSite(sha, saw, deps) {
  const { get, git, now, sleep } = deps;
  const deadline = now() + CHECK_LIMIT;
  for (;;) {
    let read = { ...(await readRevision(get)), at: now() };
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
 * Link to a run, with the time at which its check first saw each commit. The time of a status is
 * when it was written, which can be long after the read, and the plan fixes the text of a line.
 * @param {string} runUrl - The address of the run.
 * @param {Map<string, number>} saw - When the run's own check first saw each commit.
 * @returns {string} The address, with the times in its fragment if there are any.
 */
function linkTo(runUrl, saw) {
  const seen = [...saw].map(
    ([id, at]) => `${id}@${new Date(at).toISOString()}`,
  );
  return seen.length > 0 ? `${runUrl}#saw=${seen.join(",")}` : runUrl;
}

/**
 * The reads that a status holds: those in its link and, unless the link has it, the one that its
 * text names, at the time of the status.
 * @param {object} status - The status.
 * @returns {Map<string, number>} The time of the read of each commit.
 */
function readsIn(status) {
  const reads = new Map();
  const served = servedCommit(status.description);
  if (served) reads.set(served, Date.parse(status.created_at));
  const seen = /([0-9a-f]{40})@(\d{4}-\d\d-\d\dT[\d:.]+Z)/gu;
  for (const [, id, at] of (status.target_url ?? "").matchAll(seen)) {
    reads.set(id, Date.parse(at));
  }
  return reads;
}

/**
 * The delivery statuses of the commits on main, and the writes that keep to the plan's order.
 */
class Records {
  #github;
  #runUrl;
  #statuses = new Map();
  // The commits as they landed on main, oldest first.
  main = [];

  constructor({ github, runUrl }) {
    this.#github = github;
    this.#runUrl = runUrl;
  }

  /**
   * Take in main and the newest status of each context on its commits. This comes after the
   * run's own line is written: of two jobs that overlap, one then sees the line of the other.
   * @param {string[]} main - The commits as they landed on main, oldest first.
   */
  async load(main) {
    this.main = main;
    const tracked = await this.#github.trackedCommits(main.at(-1));
    for (const [sha, statuses] of tracked) {
      if (!this.#statuses.has(sha)) this.#statuses.set(sha, statuses);
    }
    for (const sha of this.recorded) {
      if (!this.isClosed(sha)) await this.look(sha);
    }
  }

  /**
   * What the statuses known so far say of a commit.
   * @param {string} sha - The commit.
   * @returns {object | undefined} Its record, or undefined if the commit has no record line.
   */
  of(sha) {
    const statuses = this.#statuses.get(sha) ?? [];
    const changes = statuses.filter(({ context }) =>
      sameContext(context, CHANGE),
    );
    if (changes.length === 0) return undefined;
    const deliveries = changes.filter(
      ({ description }) => parseLine(description).delivered,
    );
    const newest = deliveries[0] ?? changes[0];
    const lag = statuses.find(({ context }) => sameContext(context, LAG));
    return {
      ...parseLine(newest.description),
      line: newest.description,
      url: newest.target_url,
      buried: newest !== changes[0],
      deliveredAt: Date.parse(deliveries.at(-1)?.created_at),
      lag: lag?.description,
    };
  }

  /**
   * Whether a commit's record needs no further look: it has its lag, and its line agrees. A lag
   * that is not marked "carried" was written under a Delivered line, so another line on top of it
   * has buried that one.
   * @param {string} sha - The commit.
   * @returns {boolean} True if the commit needs no further look.
   */
  isClosed(sha) {
    const { lag, delivered, buried } = this.of(sha);
    return (
      lag !== undefined && !buried && (delivered || lag.includes("carried"))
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
   * Find what the last recorded delivery was at some time.
   * @param {number} time - The time in milliseconds.
   * @returns {Promise<string | undefined>} The commit, if there was one.
   */
  async lastDeliveryBefore(time) {
    for (const sha of this.main.toReversed()) {
      if (!this.of(sha)?.delivered) continue;
      // The newest Delivered line can be a later copy of an earlier one.
      if (!(this.of(sha).deliveredAt < time)) await this.reload(sha);
      if (this.of(sha).deliveredAt < time) return sha;
    }
    return undefined;
  }

  /**
   * Find the first later commit that delivered this one. Each commit of this list is in the
   * history of those after it, and that alone decides.
   * @param {string} sha - The commit.
   * @returns {string | undefined} The later commit, if there is one.
   */
  carrierOf(sha) {
    return this.main
      .slice(this.main.indexOf(sha) + 1)
      .find((later) => this.of(later)?.delivered);
  }

  /**
   * Read all statuses of a commit again. A status already seen with its id
   * stays, even if the reply lacks it.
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
   * @param {string} url - The address of the run that the status links to.
   * @returns {Promise<object>} The new status.
   */
  async write(sha, context, line, url = this.#runUrl) {
    const status = { ...line, context, target_url: url };
    const written = await this.#github.createStatus(sha, status);
    this.#merge(sha, [written]);
    return written;
  }

  /**
   * Look at all statuses of a commit. If another line stands above its newest Delivered line,
   * write that one again, linked to the run that it came from.
   * @param {string} sha - The commit.
   */
  async look(sha) {
    await this.reload(sha);
    const record = this.of(sha);
    if (record?.buried) {
      const line = statusLine("success", record.line);
      await this.write(sha, CHANGE, line, record.url);
    }
  }

  /**
   * Write a record line, unless the commit keeps the one it has. Record jobs can overlap, so the
   * commit is looked at just before and just after. If the newest line that landed in between is
   * one that the commit keeps, it is written again, linked to the run that it came from: a
   * Delivered line by `look`, any other here. One that landed after the run's own line stays,
   * unless its job keeps the run's line in turn: that job then writes the run's line again.
   * @param {string} sha - The commit.
   * @param {import("./delivery-rules.mjs").Line} line - The line.
   * @param {string} outcome - The outcome of the run or, for a line that settles, "finished".
   * @param {string} link - The address of the run that the line links to.
   * @returns {Promise<boolean>} False if the commit kept another line instead.
   */
  async writeLine(sha, line, outcome, link = this.#runUrl) {
    await this.look(sha);
    if (keepsLine(this.of(sha)?.line, outcome)) return false;
    const own = await this.write(sha, CHANGE, line, link);
    await this.look(sha);
    const { delivered, line: present } = this.of(sha);
    if (delivered) return present === line.description;
    // A write that is retried can leave the run's own line there twice.
    const isOwn = ({ target_url: url, description }) =>
      url === link && description === line.description;
    const changes = this.#statuses
      .get(sha)
      .filter(({ context }) => sameContext(context, CHANGE));
    const landed = changes.find((status) => !isOwn(status));
    if (!keepsLine(landed?.description, outcome)) return true;
    if (landed.id > own.id) {
      return (
        isOwn(changes[0]) ||
        keepsLine(line.description, outcomeOf(landed.description))
      );
    }
    const { state, description, target_url: url } = landed;
    await this.write(sha, CHANGE, statusLine(state, description), url);
    await this.look(sha);
    return false;
  }

  /**
   * List the recorded reads that can show a commit as served. The statuses hold them: on the
   * commits that a read settled, and on the last recorded delivery of its time.
   * @param {number} since - When the oldest commit in question landed on main.
   * @returns {Promise<{id: string, at: number, own: boolean}[]>} For each read, the commit served,
   * the time, and whether a run's own check made it.
   */
  async reads(since) {
    const start = this.main.findLastIndex(
      (sha) => this.of(sha)?.deliveredAt < since,
    );
    const found = [];
    for (const sha of this.main.slice(Math.max(start, 0))) {
      if (!this.of(sha)) continue;
      for (const status of await this.reload(sha)) {
        const own = status.creator?.login === RUN_ACCOUNT;
        for (const [id, at] of readsIn(status)) found.push({ id, at, own });
      }
    }
    return found;
  }
}

/**
 * Settle earlier commits as delivered. No commit is settled as not delivered: the site may not
 * serve the new file yet.
 * @param {Records} records - The records.
 * @param {string | undefined} served - The commit that the run's own check read, if any.
 * @param {(id: string, sha: string) => boolean} contains - Whether git history has sha in id.
 * @returns {Promise<string[]>} The commits settled.
 */
async function settle(records, served, contains) {
  const settled = [];
  // Newest first: a commit that is settled here can carry the ones before it.
  for (const sha of records.recorded.toReversed()) {
    const { uncertain, finished } = records.of(sha);
    if (!uncertain) continue;
    // A later recorded delivery comes before the read, and gives the commit its own words
    // and link: this run may have read nothing.
    const carrier = records.carrierOf(sha);
    let line;
    let link;
    if (carrier !== undefined) {
      const delivery = records.of(carrier);
      line = statusLine("success", delivery.line);
      link = delivery.url;
    } else if (finished && served && contains(served, sha)) {
      line = deliveredLine(served);
    }
    if (line && (await records.writeLine(sha, line, "finished", link))) {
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
  const landed = new Map();
  for (const sha of records.recorded) {
    const { delivered, lag } = records.of(sha);
    if (!lag && (delivered || records.carrierOf(sha))) {
      landed.set(sha, await github.landedAt(sha));
    }
  }
  const starts = [...landed.values()].filter((start) => start !== undefined);
  const reads =
    starts.length > 0 ? await records.reads(Math.min(...starts)) : [];
  for (const [id, at] of saw) reads.push({ id, at, own: true });
  // The delivery agent can write a run's line again with its link, and so with the same time.
  reads.sort((a, b) => a.at - b.at || b.own - a.own);

  const notes = [];
  for (const [sha, start] of landed) {
    const first = reads.find(({ id }) => git.contains(id, sha));
    if (!first || start === undefined) {
      notes.push(`The lag of ${sha} is not known, so none is recorded.`);
      continue;
    }
    await records.reload(sha);
    const { lag, delivered } = records.of(sha);
    if (lag) continue; // Another job wrote it meanwhile.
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
 * Write the records of one run on main, after its validation, build, and deploy jobs have ended.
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
  git.fetchMain(); // If this fails, the main that the job checked out stands.

  const { validate, build, deploy } = await github.jobs();
  const judged = judgeJobs(validate, build, deploy, git.main().at(-1) === sha);
  let { line } = judged;
  const saw = new Map();
  let read = { kind: "none" };
  if (judged.outcome === "stopped") {
    const log = await github.jobLog(deploy.id);
    line = stoppedLine(log === null ? null : deployStepLog(log));
  } else if (judged.outcome === "finished") {
    try {
      read = await checkSite(sha, saw, deps);
    } catch (error) {
      console.error(error);
    }
    line = read.confirms ? deliveredLine(read.id) : unconfirmedLine(read);
  }
  say(`**${line.description}**`);
  if (read.confirms) {
    const seconds = Math.round(
      (read.at - Date.parse(judged.finishedAt)) / 1000,
    );
    say(`First correct read: ${seconds} s after the deploy step ended.`);
  }

  const records = new Records({ github, runUrl: linkTo(runUrl, saw) });
  if (!(await records.writeLine(sha, line, judged.outcome))) {
    say(`The commit keeps another line: ${records.of(sha).line}`);
  }
  git.fetchMain(); // Main may have moved on since the job began.
  await records.load(git.main());

  const last = read.at && (await records.lastDeliveryBefore(read.at));
  for (const settled of await settle(records, read.id, git.contains)) {
    say(`Settled as delivered: ${settled}.`);
  }
  for (const note of await writeLags(records, saw, deps)) say(note);

  const site = siteLine(read, last, git.contains);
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
 * How long GitHub asks to wait, if a failed reply says that a rate limit is reached. A GraphQL
 * reply can say so with status 200.
 * @param {number} status - The status of the failed reply.
 * @param {Headers} headers - The headers of the reply.
 * @param {string} text - The body of the reply.
 * @param {number} time - The time in milliseconds.
 * @returns {number | undefined} The wait in milliseconds, or undefined for any other reply.
 */
function limitedFor(status, headers, text, time) {
  if (![200, 403, 429].includes(status)) return undefined;
  if (headers.has("retry-after")) return headers.get("retry-after") * 1000;
  if (headers.get("x-ratelimit-remaining") === "0") {
    return Math.max(0, headers.get("x-ratelimit-reset") * 1000 - time) + 1000;
  }
  return status === 429 || /rate.limit/iu.test(text) ? 60 * 1000 : undefined;
}

/**
 * The parts of the GitHub API that the job uses.
 * @param {object} env - The job's environment.
 * @param {(ms: number) => Promise<void>} sleep - Waits.
 * @param {typeof fetch} request - Sends a request.
 * @param {() => number} now - The time in milliseconds.
 * @returns {object} The operations that {@link recordRun} needs.
 */
export function githubClient(env, sleep, request = fetch, now = Date.now) {
  const [owner, name] = env.GITHUB_REPOSITORY.split("/");
  const ownerLogin = owner.toLowerCase();
  const repository = `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}`;

  let limitWait = LIMIT_WAIT;

  const send = async (url, body, retried = []) => {
    for (let attempt = 1; ; attempt += 1) {
      let failure;
      let wait = 1000 * 2 ** attempt;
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
        // GraphQL reports its errors in the body, and can send part of the data beside them.
        const refused =
          response.ok &&
          url === env.GITHUB_GRAPHQL_URL &&
          JSON.parse(text).errors;
        if (response.ok && !refused) return text;
        const { status, headers } = response;
        failure = new Error(`${url}: HTTP ${status}: ${text}`);
        failure.status = status;
        const limited = limitedFor(status, headers, text, now());
        if (limited !== undefined) {
          wait = limited;
          limitWait -= wait;
        }
        failure.final =
          limited === undefined
            ? status < 500 && !retried.includes(status)
            : limitWait < 0;
      } catch (error) {
        failure = error;
      }
      if (failure.final || attempt === 5) throw failure;
      await sleep(wait);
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

  const isTrusted = (creator, kind, bot) => {
    if (typeof creator?.login !== "string") return false;
    if (creator[kind] === "Bot") return creator.login === bot;
    return (
      creator[kind] === "User" &&
      ownerLogin !== "" &&
      creator.login.toLowerCase() === ownerLogin
    );
  };
  const deliveryStatuses = (statuses) =>
    statuses
      .filter(({ context }) => isDeliveryContext(context))
      .map((status) => ({ ...status, description: status.description ?? "" }));
  const trustedStatuses = async (sha) =>
    deliveryStatuses(
      await pages(`${repository}/commits/${sha}/statuses?`),
    ).filter(({ creator }) => isTrusted(creator, "type", RUN_ACCOUNT));

  return {
    // The run's validation, build, and deploy jobs, once all have ended.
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
        const build = newest(BUILD_JOB);
        const deploy = newest(DEPLOY_JOB);
        if (validate?.conclusion && build?.conclusion && deploy?.conclusion) {
          return { validate, build, deploy };
        }
        await sleep(5 * 1000);
      }
      throw new Error(
        "The run's validation, build, and deploy jobs have not ended.",
      );
    },

    // The job's log, or null if GitHub does not have it.
    async jobLog(id) {
      try {
        // The log can be missing for a moment after its job has ended.
        return await send(`${repository}/actions/jobs/${id}/logs`, null, [404]);
      } catch (error) {
        // Any other failure says nothing of the log, so the run gets no line.
        if (error.status !== 404 && error.status !== 410) throw error;
        return null;
      }
    },

    // All trusted delivery statuses of a commit.
    statuses: trustedStatuses,

    // The new status.
    createStatus: (sha, status) =>
      json(`${repository}/statuses/${sha}`, status),

    /**
     * Find the commits that have delivery records, with one request for every 100 commits.
     * @param {string} head - The head of main.
     * @returns {Promise<Map<string, object[]>>} The newest trusted status of each context, or all
     * trusted statuses where an untrusted one could stand on top, by commit.
     */
    async trackedCommits(head) {
      const query = `query($owner: String!, $name: String!, $head: GitObjectID!, $after: String) {
        repository(owner: $owner, name: $name) { object(oid: $head) { ... on Commit {
          history(first: 100, after: $after) {
            pageInfo { hasNextPage endCursor }
            nodes { oid status { contexts { context description targetUrl createdAt creator { __typename login } } } }
          }
        } } }
      }`;
      const tracked = new Map();
      for (let after = null; ;) {
        const reply = await json(env.GITHUB_GRAPHQL_URL, {
          query,
          variables: { owner, name, head, after },
        });
        const { nodes, pageInfo } = reply.data.repository.object.history;
        for (const { oid, status } of nodes) {
          const listed = status?.contexts ?? [];
          const suspect = listed.some(
            ({ context, creator }) =>
              !isTrusted(creator, "__typename", RUN_BOT) &&
              !plainlyOther(context),
          );
          const delivery = deliveryStatuses(listed);
          if (!suspect && delivery.length === 0) continue;
          const contexts = suspect
            ? await trustedStatuses(oid)
            : delivery.map(
                ({ context, description, targetUrl, createdAt }) => ({
                  context,
                  description,
                  target_url: targetUrl,
                  created_at: createdAt,
                }),
              );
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
