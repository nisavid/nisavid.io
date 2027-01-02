import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  DEPLOY_COMMAND,
  BUILD_JOB,
  DEPLOY_JOB,
  DEPLOY_STEP,
  SUPERSEDED_STEP,
  VALIDATE_JOB,
} from "./delivery-rules.mjs";
import {
  githubClient,
  gitRepository,
  readRevision,
  recordRun,
} from "./record-delivery.mjs";

const MINUTE = 60 * 1000;
const RUN_ACCOUNT = "github-actions[bot]";
const HOME = "<title>home</title>";
const RUN_URL = "https://example.com/run";

const idOf = (name) =>
  createHash("sha1").update(`commit ${name}`).digest("hex");
const A = idOf("A");
const B = idOf("B");
const X = idOf("X");

// The color that the plan gives a status.
const colorOf = (context, description) => {
  if (context === "delivery/lag") return "success";
  if (description.startsWith("Uncertain:")) return "pending";
  const good =
    context === "delivery/change" ? "Delivered: " : "the site serves ";
  return description.startsWith(good) ? "success" : "failure";
};

// A stand-in for GitHub, git, and the site, with every write kept in memory.
class World {
  time = 0;
  // The time within a run, which its own check moves on.
  clock = undefined;
  main = [];
  statuses = new Map();
  // The listings and writes of statuses, in order.
  calls = [];
  jobs = {};
  log = null;
  serves = "home page";
  ending = "\n";
  fetches = true;
  // Whether git breaks down once the run's own check has begun.
  breaks = false;
  summary = [];
  // Runs just before a status is written, as another job could.
  beforeWrite = () => undefined;
  // Runs just before the statuses of all commits are listed.
  beforeTracked = () => undefined;
  onFetch = () => undefined;
  afterList = () => undefined;

  constructor(parents) {
    this.parents = parents;
    this.names = new Map(
      Object.keys(parents).map((name) => [idOf(name), name]),
    );
  }

  contains(later, earlier) {
    return (
      later === earlier ||
      (this.parents[later] ?? []).some((parent) =>
        this.contains(parent, earlier),
      )
    );
  }

  write(name, context, state, description, login, target_url = RUN_URL) {
    const id = [...this.statuses.values()].flat().length + 1;
    const status = {
      id,
      context,
      state,
      description,
      target_url,
      created_at: new Date(this.clock ?? this.time).toISOString(),
      creator: { login },
    };
    const earlier = this.statuses.get(name) ?? [];
    this.statuses.set(name, [status, ...earlier]);
    return status;
  }

  // Put commit names in place of ids.
  named(text) {
    return text.replace(/[0-9a-f]{40}/gu, (id) => this.names.get(id) ?? id);
  }

  // The newest status of each kind.
  get records() {
    const lines = {};
    const lags = {};
    let site;
    for (const [name, statuses] of this.statuses) {
      const newest = (context) =>
        statuses.find((status) => status.context === context);
      const line = newest("delivery/change");
      const lag = newest("delivery/lag");
      const read = newest("delivery/site");
      if (line) lines[name] = this.named(line.description);
      if (lag) lags[name] = lag.description;
      if (read && (!site || read.id > site.id)) {
        site = { id: read.id, on: name, text: this.named(read.description) };
      }
    }
    return { lines, lags, site: site && `${site.on} ${site.text}` };
  }

  async run(name, runUrl = RUN_URL) {
    const lookUp = (id) => this.names.get(id) ?? id;
    this.summary = [];
    this.clock = this.time;
    let read = false;
    await recordRun({
      sha: idOf(name),
      runUrl,
      github: {
        jobs: async () => this.jobs,
        jobLog: async () => this.log,
        statuses: async (id) => {
          this.calls.push(`list ${lookUp(id)}`);
          const statuses = this.statuses.get(lookUp(id)) ?? [];
          this.afterList(lookUp(id));
          return statuses;
        },
        trackedCommits: async (head) => {
          this.beforeTracked();
          return new Map(
            [...this.statuses]
              .filter(([name]) => this.contains(lookUp(head), name))
              .map(([commit, statuses]) => [
                idOf(commit),
                ["delivery/change", "delivery/lag", "delivery/site"].flatMap(
                  (wanted) =>
                    statuses
                      .filter(({ context }) => context === wanted)
                      .slice(0, 1)
                      .map(
                        ({ context, description, target_url, created_at }) => ({
                          context,
                          description,
                          target_url,
                          created_at,
                        }),
                      ),
                ),
              ]),
          );
        },
        createStatus: async (
          id,
          { context, state, description, target_url },
        ) => {
          assert.ok(description.length <= 140, description);
          assert.equal(state, colorOf(context, description), description);
          // Only a line that is written again, on its commit or on one that it settles, can link
          // to another run.
          assert.ok(
            target_url.split("#")[0] === runUrl ||
              [...this.statuses.values()]
                .flat()
                .some(
                  (status) =>
                    status.description === description &&
                    status.target_url === target_url,
                ),
          );
          this.beforeWrite(lookUp(id), description);
          this.calls.push(`write ${lookUp(id)} ${context}`);
          return this.write(
            lookUp(id),
            context,
            state,
            description,
            RUN_ACCOUNT,
            target_url,
          );
        },
        landedAt: async (id) => this.landed?.[lookUp(id)],
      },
      git: {
        fetchMain: () => {
          if (this.breaks && read) {
            read = false;
            throw new Error("no git");
          }
          this.onFetch();
          return this.fetches;
        },
        knows: (id) => this.names.has(id),
        contains: (id, sha) => this.contains(lookUp(id), lookUp(sha)),
        main: () => this.main.map(idOf),
      },
      get: async (url) => {
        read = true;
        return this.reply(url);
      },
      now: () => this.clock,
      sleep: async (ms) => {
        this.clock += ms;
      },
      say: (text) => this.summary.push(this.named(text)),
    });
    this.clock = undefined;
  }

  reply(url) {
    if (this.serves === "error") throw new TypeError("fetch failed");
    if (this.serves === "timeout") {
      throw new DOMException("too late", "TimeoutError");
    }
    const file = new URL(url).pathname === "/revision.txt";
    return Buffer.from(
      file && this.serves !== "home page"
        ? idOf(this.serves) + this.ending
        : HOME,
    );
  }
}

const ended = (name, conclusion, steps = []) => ({
  name,
  conclusion,
  steps: steps.map(([step, result]) => ({
    name: step,
    conclusion: result,
    started_at: new Date(0).toISOString(),
    completed_at: new Date(0).toISOString(),
  })),
});
const validated = ended(VALIDATE_JOB, "success");
const built = ended(BUILD_JOB, "success");
const finishedDeploy = {
  validate: validated,
  build: built,
  deploy: ended(DEPLOY_JOB, "success", [
    [SUPERSEDED_STEP, "success"],
    [DEPLOY_STEP, "success"],
  ]),
};
const failedBefore = {
  validate: validated,
  build: built,
  deploy: ended(DEPLOY_JOB, "failure", [
    ["Install dependencies", "failure"],
    [DEPLOY_STEP, "skipped"],
  ]),
};

// The scenarios of the reference classifier, from their text form.
const readScenarios = () => {
  const [logText, ...scenarioTexts] = readFileSync(
    new URL("fixtures/delivery-scenarios.txt", import.meta.url),
    "utf8",
  ).split(/^scenario /mu);
  const logs = Object.fromEntries(
    logText
      .split(/^log /mu)
      .slice(1)
      .map((text) => {
        const [name, ...lines] = text.trimEnd().split("\n");
        return [name, lines.map((line) => line.trimStart())];
      }),
  );
  const scenarios = scenarioTexts.map((text) => {
    const [name, commits, ...lines] = text.trimEnd().split("\n");
    const parents = Object.fromEntries(
      [...commits.matchAll(/(\w)<(\w?)/gu)].map(([, child, parent]) => [
        child,
        parent ? [parent] : [],
      ]),
    );
    const events = [];
    for (const line of lines) {
      if (line.startsWith("  ")) events.at(-1).changes.push(line.trimStart());
      else events.push({ text: line, changes: [] });
    }
    return {
      name,
      parents,
      deliveredX: / delivered X$/u.test(commits),
      events,
    };
  });
  return { logs, scenarios };
};

// Set up the jobs, the log, and the site for a run or read of a scenario.
const stage = (world, what, logs) => {
  let match = /site (.+?)(?: \+ (.+))?$|check did not run$/u.exec(what);
  if (match) {
    world.serves = match[1] ?? "A";
    world.ending = match[2] ? JSON.parse(match[2]) : "";
    world.breaks = !match[1];
  }
  const run = (conclusion, steps) => {
    world.jobs = {
      validate: validated,
      build: built,
      deploy: ended(DEPLOY_JOB, conclusion, steps),
    };
  };
  if ((match = /^checks (\w+) at (.+)$/u.exec(what))) {
    world.jobs = {
      validate: ended(VALIDATE_JOB, match[1], [[match[2], match[1]]]),
      build: ended(BUILD_JOB, "skipped"),
      deploy: ended(DEPLOY_JOB, "skipped"),
    };
  } else if (what === "deploy off") {
    run("skipped");
  } else if (what === "deploy waiting") {
    run("cancelled");
  } else if ((match = /^superseded, job (\w+)$/u.exec(what))) {
    run(match[1], [
      [SUPERSEDED_STEP, "success"],
      [DEPLOY_STEP, "skipped"],
      ["Remove Functions parameter file", match[1]],
    ]);
  } else if ((match = /^job (\w+) at (.+)$/u.exec(what))) {
    run(match[1], [
      [match[2], match[1]],
      [DEPLOY_STEP, "skipped"],
    ]);
  } else if (what.startsWith("deploy finished, ")) {
    world.jobs = finishedDeploy;
  } else if ((match = /^deploy (\w+), log (.+)$/u.exec(what))) {
    run(match[1], [
      [SUPERSEDED_STEP, "success"],
      [DEPLOY_STEP, match[1]],
    ]);
    const lines = logs[match[2]];
    world.log =
      lines.length === 0
        ? null
        : [
            "##[group]Run echo before",
            "Error: not from the deploy step",
            `##[group]Run ${DEPLOY_COMMAND}--only hosting,functions`,
            "##[endgroup]",
            ...lines,
            "##[group]Run rm -f file",
            "✔  hosting[demo-site]: release complete",
          ]
            .map((line) => `2026-12-26T12:09:01.3170701Z ${line}\n`)
            .join("");
  } else if (!/^(?:site|check) /u.test(what)) {
    throw new Error(`unknown event: ${what}`);
  }
};

// Add an event's expected changes to the records expected so far.
const expectChanges = (expected, changes) => {
  let own;
  for (const change of changes) {
    const [, kind, name, text] = /^(\w+)(?: (only|\w)(?= ))? (.+)$/u.exec(
      change,
    );
    if (kind === "line") expected.lines[name] = text;
    else if (kind === "lag") expected.lags[name] = text;
    else if (kind === "site") expected.site = `${name} ${text}`;
    else own = { text, kept: name === "only" };
  }
  return own;
};

// Bring this job's wording to that of the scenarios.
const shorten = ({ lines, lags, site }) => {
  const each = (records, change) =>
    Object.fromEntries(
      Object.entries(records).map(([name, text]) => [name, change(text)]),
    );
  return {
    lines: each(lines, (text) =>
      text.replace(
        /^Uncertain: not claimed as delivered; its (deploy \w+).*$/u,
        "Uncertain, $1",
      ),
    ),
    lags: each(lags, (text) =>
      text
        .replace(" 0 s, ended", "")
        .replace("a run's own check", "own")
        .replace("a later read", "later"),
    ),
    site,
  };
};

const { logs, scenarios } = readScenarios();

test("has every scenario of the reference", () => {
  const names = scenarios.map(({ name }) => name).join(" = ");
  for (let number = 1; number <= 57; number += 1) {
    assert.match(names, new RegExp(`S${String(number).padStart(2, "0")}\\b`));
  }
});

for (const { name, parents, deliveredX, events } of scenarios) {
  test(`records as the reference does: ${name}`, async () => {
    const world = new World(parents);
    const expected = { lines: {}, lags: {}, site: undefined };
    if (parents.X) world.main.push("X");
    if (deliveredX) {
      world.write("X", "delivery/change", "success", "Delivered: X", "agent");
      world.write("X", "delivery/lag", "success", "0 min 0 s", "agent");
      Object.assign(expected.lines, { X: "Delivered: X" });
      Object.assign(expected.lags, { X: "0 min 0 s" });
    }
    world.landed = {};
    for (const { text, changes } of events) {
      const [, at, kind, rest] = /^(\d+) (\w+) (.+)$/u.exec(text);
      world.time = at * MINUTE;
      if (kind === "merge") {
        world.main.push(rest);
        world.landed[rest] = world.time;
        continue;
      }
      if (kind === "read") {
        // The delivery agent makes this read. What the reference says it writes is written here.
        expectChanges(expected, changes);
        for (const change of changes) {
          const [, record, commit, line] = /^(\w+) (\w) (.+)$/u.exec(change);
          const context = record === "line" ? "change" : record;
          world.write(
            commit,
            `delivery/${context}`,
            "success",
            line.replace(/(?<=serves )\w\b/u, idOf),
            "agent",
          );
        }
        continue;
      }
      const [, commit, what] = /^(\w) (.+)$/u.exec(rest);
      stage(world, what, logs);
      await world.run(commit);
      const own = expectChanges(expected, changes);
      assert.deepEqual(shorten(world.records), expected, text);
      const [first] = world.summary;
      assert.ok(first.startsWith(`**${own.text}`), first);
      assert.equal(
        world.summary.some((line) => line.startsWith("The commit keeps")),
        own.kept,
        text,
      );
    }
  });
}

// Commits on main, one after another, that all landed at minute 0. Their deploys finish.
const mainOf = (...names) => {
  const world = new World(
    Object.fromEntries(
      names.map((name, index) => [name, names.slice(0, index).slice(-1)]),
    ),
  );
  world.main = names;
  world.landed = Object.fromEntries(names.map((name) => [name, 0]));
  world.jobs = finishedDeploy;
  world.ending = "";
  return world;
};

// The same, with the first commit delivered.
const firstDelivered = async (...names) => {
  const world = mainOf(...names);
  world.serves = names[0];
  await world.run(names[0]);
  return world;
};

const linesOf = (world, name) =>
  world.statuses
    .get(name)
    .filter(({ context }) => context === "delivery/change")
    .map(({ description }) => world.named(description));

test("writes the Delivered line again after another job's line lands on it", async () => {
  // B's job settles A just before A's own job writes its line.
  const world = mainOf("A", "B");
  world.serves = "error";
  world.beforeWrite = (name) => {
    world.beforeWrite = () => undefined;
    assert.equal(name, "A");
    world.write(
      "A",
      "delivery/change",
      "success",
      `Delivered: the site serves ${B}`,
      RUN_ACCOUNT,
    );
  };
  await world.run("A");
  const lines = linesOf(world, "A");
  assert.deepEqual(
    lines.map((line) => line.split(":")[0]),
    ["Delivered", "Uncertain", "Delivered"],
  );
  assert.equal(lines[0], "Delivered: the site serves B");
  assert.ok(
    world.summary.includes(
      "The commit keeps another line: Delivered: the site serves B",
    ),
  );
});

test("repairs a buried Delivered line that a failed job left", async () => {
  const world = mainOf("A", "B");
  world.serves = "A";
  await world.run("A", `${RUN_URL}/A`);
  world.write("A", "delivery/change", "failure", "Not delivered: x", "agent");
  world.jobs = failedBefore;
  await world.run("B", `${RUN_URL}/B`);
  const [repaired, , original] = world.statuses
    .get("A")
    .filter(({ context }) => context === "delivery/change");
  assert.equal(repaired.description, `Delivered: the site serves ${A}`);
  // It still links to the run that saw the delivery, with the time of that read.
  assert.equal(
    original.target_url,
    `${RUN_URL}/A#saw=${A}@1970-01-01T00:00:00.000Z`,
  );
  assert.equal(repaired.target_url, original.target_url);
  assert.match(world.records.lines.B, /^Not delivered: failed at Install/u);
});

test("does not list the statuses of settled commits again", async () => {
  const world = mainOf("A", "B");
  world.serves = "A";
  await world.run("A");
  world.calls = [];
  world.jobs = failedBefore;
  await world.run("B");
  assert.ok(world.calls.includes("list B"));
  assert.ok(!world.calls.includes("list A"));

  // The same goes for a failed commit that a later delivery carried.
  const carried = await firstDelivered("X", "A", "B", "C");
  carried.jobs = failedBefore;
  await carried.run("A");
  carried.jobs = finishedDeploy;
  carried.serves = "B";
  await carried.run("B");
  assert.match(carried.records.lags.A, /; carried$/u);
  carried.calls = [];
  carried.jobs = failedBefore;
  await carried.run("C");
  assert.ok(!carried.calls.includes("list A"));
});

test("keeps trying for five minutes, and stops at the first read that confirms", async () => {
  const world = mainOf("A", "B");
  const reply = world.reply.bind(world);
  const urls = [];
  world.serves = "A";
  world.reply = (url) => {
    if (url.includes("revision.txt")) urls.push(url);
    if (urls.length === 4) world.serves = "B";
    return reply(url);
  };
  await world.run("B");
  assert.equal(urls.length, 4);
  assert.equal(new Set(urls).size, 4);
  assert.equal(world.records.lines.B, "Delivered: the site serves B");
  assert.equal(world.records.lags.B, "0 min 30 s, ended by a run's own check");
  assert.ok(
    world.summary.includes(
      "First correct read: 30 s after the deploy step ended.",
    ),
  );

  const never = mainOf("A", "B");
  let reads = 0;
  never.reply = (url) => {
    if (url.includes("revision.txt")) reads += 1;
    return Buffer.from(HOME);
  };
  await never.run("B");
  assert.equal(reads, 31);
  assert.match(never.records.lines.B, /own check got the home page$/u);
  assert.equal(never.records.site, undefined);
});

test("settles nothing by a commit that a failed fetch left unknown", async () => {
  const world = mainOf("A", "B");
  world.serves = "A";
  await world.run("A");
  world.serves = "unknown";
  world.fetches = false;
  const before = world.records;
  await world.run("B");
  assert.match(world.records.lines.B, /could not look up in git/u);
  assert.equal(world.records.site, before.site);

  // A commit that git already knows needs no fetch.
  world.serves = "B";
  await world.run("B");
  assert.equal(world.records.lines.B, "Delivered: the site serves B");

  // Nor does one that shows an earlier delivery.
  world.serves = "A";
  await world.run("B");
  assert.equal(
    world.records.site,
    "B Differs: the site serves A, last recorded delivery was B",
  );
});

const stoppedDeploy = {
  validate: validated,
  build: built,
  deploy: ended(DEPLOY_JOB, "failure", [[DEPLOY_STEP, "failure"]]),
};

const readBy = (world, on, served, minute) => {
  world.time = minute * MINUTE;
  const text = `the site serves ${idOf(served)}`;
  world.write(on, "delivery/site", "success", text, "agent");
};

test("ends every lag at the first recorded read, whoever made it", async () => {
  const world = await firstDelivered("W", "X", "A", "B", "C");
  world.time = MINUTE;
  world.serves = "X";
  await world.run("X");
  Object.assign(world.landed, { A: 5 * MINUTE, B: 5 * MINUTE, C: 5 * MINUTE });
  world.time = 5 * MINUTE;
  world.jobs = stoppedDeploy;
  await world.run("A");
  await world.run("B");
  assert.equal(world.records.lags.B, undefined);
  // A later read of B is recorded on X, the last recorded delivery.
  readBy(world, "X", "B", 7);
  world.time = 20 * MINUTE;
  world.jobs = finishedDeploy;
  world.serves = "C";
  world.calls = [];
  await world.run("C");
  assert.equal(world.records.lines.B, "Delivered: the site serves C");
  assert.equal(world.records.lags.A, "2 min 0 s, ended by a later read");
  assert.equal(world.records.lags.B, "2 min 0 s, ended by a later read");
  assert.equal(world.records.lags.C, "15 min 0 s, ended by a run's own check");
  // The search begins at the last delivery from before those commits.
  assert.ok(world.calls.includes("list X"));
  assert.ok(!world.calls.includes("list W"));
});

test("finds a read from before the last delivery", async () => {
  const world = await firstDelivered("X", "A", "B");
  world.jobs = stoppedDeploy;
  await world.run("B");
  readBy(world, "X", "B", 7);
  world.time = 9 * MINUTE;
  world.jobs = finishedDeploy;
  world.serves = "B";
  await world.run("A");
  world.time = 20 * MINUTE;
  await world.run("B");
  assert.equal(world.records.lags.B, "7 min 0 s, ended by a later read");
});

test("ends a carried lag at the read, not at the late write of its status", async () => {
  const world = mainOf("A", "B");
  world.time = 10 * MINUTE;
  world.serves = "B";
  world.beforeWrite = () => {
    world.beforeWrite = () => undefined;
    world.clock += 2 * MINUTE;
  };
  await world.run("B");
  assert.equal(world.records.lags.B, "10 min 0 s, ended by a run's own check");
  // The job of A comes last, and knows that read only from the statuses.
  world.time = 20 * MINUTE;
  world.jobs = stoppedDeploy;
  await world.run("A");
  assert.equal(world.records.lags.A, "10 min 0 s, ended by a run's own check");
});

test("ends the lag at the read of a job that died before it wrote the lag", async () => {
  const world = mainOf("A", "B");
  world.time = 10 * MINUTE;
  world.serves = "A";
  world.beforeWrite = () => {
    world.clock += 2 * MINUTE;
    world.beforeWrite = () => {
      throw new Error("the job died");
    };
  };
  await assert.rejects(world.run("A"), /the job died/u);
  assert.equal(world.records.lines.A, "Delivered: the site serves A");
  assert.equal(world.records.lags.A, undefined);
  world.beforeWrite = () => undefined;
  world.time = 20 * MINUTE;
  world.jobs = failedBefore;
  await world.run("B");
  assert.equal(world.records.lags.A, "10 min 0 s, ended by a run's own check");
});

for (const [last, line] of [
  ["A", /own check read commit A$/u],
  ["error", /no usable reply/u],
]) {
  test(`ends the lag where an unconfirmed check first saw the commit, when it ends with ${last}`, async () => {
    const world = mainOf("A", "B", "C");
    world.time = 10 * MINUTE;
    world.serves = "A";
    world.onFetch = () => {
      // The first fetch comes before the check, the second after its first read.
      world.onFetch = () => {
        world.serves = last;
      };
    };
    await world.run("B");
    world.onFetch = () => undefined;
    assert.match(world.records.lines.B, line);
    world.time = 20 * MINUTE;
    world.jobs = stoppedDeploy;
    await world.run("A");
    assert.equal(world.records.lags.A, undefined);
    world.time = 30 * MINUTE;
    world.jobs = finishedDeploy;
    world.serves = "C";
    await world.run("C");
    assert.equal(
      world.records.lags.A,
      "10 min 0 s, ended by a run's own check",
    );
    assert.equal(
      world.records.lags.B,
      "30 min 0 s, ended by a run's own check",
    );
  });
}

test("ends the lag at a read of a check that git then broke", async () => {
  const world = mainOf("A", "B");
  world.time = 10 * MINUTE;
  world.serves = "A";
  world.breaks = true;
  await world.run("A");
  assert.match(world.records.lines.A, /own check could not run$/u);
  world.breaks = false;
  world.time = 30 * MINUTE;
  world.serves = "B";
  await world.run("B");
  assert.equal(world.records.lags.A, "10 min 0 s, ended by a run's own check");
});

test("ends the lag at the run's own read where the commit keeps another line", async () => {
  const world = mainOf("A", "B");
  world.time = 10 * MINUTE;
  world.serves = "A";
  world.onFetch = () => {
    // The first fetch comes before the check, the second after its first read.
    world.onFetch = () => {
      world.onFetch = () => undefined;
      world.clock += 2 * MINUTE;
      const text = `Delivered: the site serves ${B}`;
      world.write("A", "delivery/change", "success", text, RUN_ACCOUNT);
    };
  };
  await world.run("A");
  assert.deepEqual(linesOf(world, "A"), ["Delivered: the site serves B"]);
  assert.equal(world.records.lags.A, "10 min 0 s, ended by a run's own check");
});

test("names the run's own check where the agent wrote its line and link again", async () => {
  const world = mainOf("A", "B");
  world.time = 10 * MINUTE;
  world.serves = "A";
  world.beforeWrite = () => {
    world.beforeWrite = () => {
      throw new Error("the job died");
    };
  };
  await assert.rejects(world.run("A"), /the job died/u);
  world.beforeWrite = () => undefined;
  const [{ description, target_url: url }] = world.statuses.get("A");
  world.write("A", "delivery/change", "failure", "Not delivered: x", "agent");
  world.write("A", "delivery/change", "success", description, "agent", url);
  world.time = 20 * MINUTE;
  world.jobs = failedBefore;
  await world.run("B");
  assert.equal(world.records.lags.A, "10 min 0 s, ended by a run's own check");
});

test("lists the statuses of a backlog in proportion to its length", async () => {
  const listings = async (length) => {
    const names = Array.from({ length }, (_, index) => `c${index}`);
    const world = await firstDelivered(...names);
    const last = names.at(-1);
    world.jobs = failedBefore;
    for (const name of names.slice(1, -1)) await world.run(name);
    world.calls = [];
    world.jobs = finishedDeploy;
    world.serves = last;
    world.time = MINUTE;
    await world.run(last);
    assert.equal(Object.keys(world.records.lags).length, length);
    return world.calls.filter((call) => call.startsWith("list ")).length;
  };
  const ten = await listings(10);
  assert.ok((await listings(40)) <= 4 * ten + 4);
});

test("writes one lag where another job has just written it", async () => {
  const world = mainOf("A", "B");
  world.serves = "A";
  world.landed = {
    get A() {
      // The next listing of A finds the reads. The lag lands after it.
      world.afterList = () => {
        world.afterList = () => undefined;
        const text = "3 min 0 s, ended by a later read";
        world.write("A", "delivery/lag", "success", text, "agent");
      };
      return 0;
    },
  };
  await world.run("A");
  const lags = world.statuses
    .get("A")
    .filter(({ context }) => context === "delivery/lag");
  assert.deepEqual(
    lags.map(({ description }) => description),
    ["3 min 0 s, ended by a later read"],
  );
});

for (const [outcome, jobs, minutes] of [
  ["finished", finishedDeploy, 5], // The check takes five minutes.
  ["stopped", stoppedDeploy, 0],
]) {
  test(`settles a ${outcome} deploy by a delivery that another job records meanwhile`, async () => {
    const world = mainOf("A", "B");
    world.jobs = jobs;
    world.serves = "error";
    world.main = ["A"];
    // B lands and is recorded just before this job writes its own line.
    world.beforeWrite = () => {
      world.beforeWrite = () => undefined;
      world.main = ["A", "B"];
      const text = `Delivered: the site serves ${B}`;
      world.write("B", "delivery/change", "success", text, RUN_ACCOUNT);
    };
    await world.run("A");
    assert.equal(world.records.lines.A, "Delivered: the site serves B");
    assert.match(world.records.lags.A, new RegExp(`^${minutes} min 0 s,`));
  });
}

test("settles a stopped deploy through the later one that the read settles", async () => {
  const world = await firstDelivered("X", "A", "B", "C");
  world.jobs = stoppedDeploy;
  await world.run("A");
  world.jobs = finishedDeploy;
  world.serves = "error";
  await world.run("B");
  world.serves = "B";
  await world.run("C");
  assert.equal(world.records.lines.A, "Delivered: the site serves B");
  assert.equal(world.records.lines.B, "Delivered: the site serves B");
  assert.doesNotMatch(world.records.lags.A, /carried/u);
  assert.match(world.records.lines.C, /^Uncertain:/u);
});

for (const [died, order] of [
  ["B", ["A", "B"]], // B's job leaves A uncertain, and B without a lag.
  ["A", ["B", "A"]], // A's job comes last, and leaves A uncertain. B has its lag.
]) {
  test(`links a settled line to the run that saw the delivery, after the job of ${died} died`, async () => {
    const world = mainOf("A", "B", "C");
    world.serves = "B";
    for (const name of order) {
      world.time += 10 * MINUTE;
      world.jobs = name === "A" ? stoppedDeploy : finishedDeploy;
      if (name !== died) {
        await world.run(name, `${RUN_URL}/${name}`);
        continue;
      }
      world.beforeWrite = () => {
        world.beforeWrite = () => {
          throw new Error("the job died");
        };
      };
      await assert.rejects(
        world.run(name, `${RUN_URL}/${name}`),
        /the job died/u,
      );
      world.beforeWrite = () => undefined;
    }
    assert.match(world.records.lines.A, /^Uncertain:/u);
    assert.equal(world.records.lags.B === undefined, died === "B");
    const seen = order.indexOf("B") + 1;

    // The run of C reads nothing.
    world.time = 30 * MINUTE;
    world.jobs = failedBefore;
    await world.run("C", `${RUN_URL}/C`);
    const [settled] = world.statuses
      .get("A")
      .filter(({ context }) => context === "delivery/change");
    assert.equal(settled.description, `Delivered: the site serves ${B}`);
    assert.equal(
      settled.target_url,
      `${RUN_URL}/B#saw=${B}@1970-01-01T00:${seen}0:00.000Z`,
    );
    assert.equal(
      world.records.lags.A,
      `${seen}0 min 0 s, ended by a run's own check`,
    );
  });
}

test("sees a commit that landed during a check without a reply", async () => {
  const world = mainOf("A", "B");
  world.main = ["A"];
  world.serves = "error";
  world.reply = () => {
    if (world.main.length === 1) world.landing = true;
    throw new TypeError("fetch failed");
  };
  world.onFetch = () => {
    if (!world.landing) return;
    world.main = ["A", "B"];
    const text = `Delivered: the site serves ${B}`;
    world.write("B", "delivery/change", "success", text, RUN_ACCOUNT);
    world.landing = false;
  };
  await world.run("A");
  assert.equal(world.records.lines.A, "Delivered: the site serves B");
});

test("compares a read with the delivery recorded before it", async () => {
  // A job that died left another line on top of the Delivered line of A.
  const world = await firstDelivered("X", "A", "B", "C");
  world.time = MINUTE;
  world.serves = "A";
  await world.run("A");
  world.write("A", "delivery/change", "failure", "Not delivered: x", "agent");
  world.time = 10 * MINUTE;
  world.serves = "X";
  await world.run("B");
  assert.equal(
    world.records.site,
    "A Differs: the site serves X, last recorded delivery was A",
  );
  assert.equal(linesOf(world, "A")[0], "Delivered: the site serves A");

  // A delivery that is recorded after the read is not compared.
  world.time = 30 * MINUTE;
  world.serves = "B";
  world.beforeTracked = () => {
    const text = `Delivered: the site serves ${idOf("C")}`;
    world.write("C", "delivery/change", "success", text, RUN_ACCOUNT);
  };
  const { reply } = world;
  world.reply = (url) => {
    const body = reply.call(world, url);
    world.clock += 1000; // The other job's line comes after this read.
    return body;
  };
  await world.run("B");
  assert.equal(world.records.site, "C the site serves B");

  // A Delivered line that is written again after the read is still an earlier delivery.
  const again = await firstDelivered("X", "A", "B");
  again.time = MINUTE;
  again.serves = "A";
  await again.run("A");
  again.time = 10 * MINUTE;
  again.serves = "X";
  again.beforeTracked = () => {
    again.clock += 1000;
    again.write("A", "delivery/change", "failure", "Not delivered: x", "agent");
    const text = `Delivered: the site serves ${A}`;
    again.write("A", "delivery/change", "success", text, RUN_ACCOUNT);
  };
  await again.run("B");
  assert.equal(
    again.records.site,
    "A Differs: the site serves X, last recorded delivery was A",
  );
});

test("looks at a commit just before and just after each line it writes", async () => {
  const world = await firstDelivered("X", "A", "B");
  world.jobs = finishedDeploy;
  world.serves = "error";
  await world.run("A");
  world.calls = [];
  world.serves = "B";
  await world.run("B");
  for (const name of ["A", "B"]) {
    const index = world.calls.indexOf(`write ${name} delivery/change`);
    assert.equal(world.calls[index - 1], `list ${name}`);
    assert.equal(world.calls[index + 1], `list ${name}`);
  }
  // Nothing is written on a commit that another job has just settled.
  const other = await firstDelivered("X", "A", "B");
  other.serves = "error";
  await other.run("A");
  other.serves = "B";
  // The first listing of A is the look at unsettled commits.
  other.afterList = (name) => {
    if (name !== "A") return;
    other.afterList = () => undefined;
    const text = `Delivered: the site serves ${B}`;
    other.write("A", "delivery/change", "success", text, RUN_ACCOUNT);
  };
  await other.run("B");
  assert.deepEqual(
    linesOf(other, "A").map((text) => text.split(":")[0]),
    ["Delivered", "Uncertain"],
  );
});

test("keeps an Uncertain line that lands while the run looks at its log", async () => {
  const world = mainOf("A", "B");
  world.jobs = failedBefore;
  world.onFetch = () => {
    world.onFetch = () => undefined;
    const text = "Uncertain: not claimed as delivered; its deploy stopped";
    world.write("A", "delivery/change", "pending", text, RUN_ACCOUNT);
  };
  await world.run("A");
  assert.match(world.records.lines.A, /^Uncertain:/u);
  assert.equal(linesOf(world, "A").length, 1);
});

// Let lines of other jobs or the delivery agent land on A, and a site status after them.
const land = (world, ...descriptions) => {
  const url = `${RUN_URL}/other`;
  for (const description of descriptions) {
    const state = colorOf("delivery/change", description);
    world.write("A", "delivery/change", state, description, "other", url);
  }
  const site = `the site serves ${X}`;
  world.write("A", "delivery/site", "success", site, "other", url);
};
// Let them land just before A's job writes its own line.
const landBefore = (world, ...descriptions) => {
  world.beforeWrite = () => {
    world.beforeWrite = () => undefined;
    land(world, ...descriptions);
  };
};
// Do something just after A's job has written its own line.
const afterOwnLine = (world, act) => {
  const { write } = world;
  world.write = (...status) => {
    const written = write.apply(world, status);
    if (status[4] === RUN_ACCOUNT) {
      world.write = write;
      act(status);
    }
    return written;
  };
};
const keeps = (world) =>
  world.summary.filter((text) => text.startsWith("The commit keeps"));

const switchedOff = {
  validate: validated,
  build: built,
  deploy: ended(DEPLOY_JOB, "skipped"),
};
const FINISHED =
  "Uncertain: not claimed as delivered; its deploy finished, but the run's own check got the home page";
const STOPPED =
  "Uncertain: not claimed as delivered; its deploy stopped, and its log is lost";
const SUPERSEDED = "Not delivered by this run: a newer commit carries it";
const NOT_SERVED = `Not delivered: the site serves ${X}`;

for (const [outcome, jobs, landed] of [
  ["failed", failedBefore, FINISHED],
  ["stopped", stoppedDeploy, FINISHED],
  ["switched off", switchedOff, "Not delivered: failed at x"],
  [
    "second switched off",
    switchedOff,
    "Not delivered: its deploy was skipped while deploys were switched off",
  ],
]) {
  test(`writes a line again that a ${outcome} run's line lands on`, async () => {
    const world = mainOf("A", "B");
    world.jobs = jobs;
    landBefore(world, landed);
    await world.run("A");
    const [newest, own, hidden] = world.statuses
      .get("A")
      .filter(({ context }) => context === "delivery/change");
    assert.equal(newest.description, landed);
    assert.equal(newest.target_url, `${RUN_URL}/other`);
    assert.equal(own.target_url, RUN_URL);
    assert.equal(hidden.description, landed);
    assert.deepEqual(keeps(world), [
      `The commit keeps another line: ${landed}`,
    ]);

    // The words that let a later read settle the commit are still there.
    if (landed !== FINISHED) return;
    world.jobs = finishedDeploy;
    world.serves = "A";
    await world.run("B");
    assert.equal(world.records.lines.A, "Delivered: the site serves A");
  });
}

test("lets its line stand on one that it may replace", async () => {
  // A read settled the uncertain commit as not delivered before the run's line landed.
  const settled = mainOf("A");
  settled.jobs = failedBefore;
  landBefore(settled, FINISHED, NOT_SERVED);
  await settled.run("A");
  assert.match(linesOf(settled, "A")[0], /^Not delivered: failed at/u);
  assert.equal(linesOf(settled, "A").length, 3);

  // A finished deploy replaces an uncertain line.
  const finished = mainOf("A");
  finished.serves = "error";
  landBefore(finished, FINISHED);
  await finished.run("A");
  assert.match(linesOf(finished, "A")[0], /no usable reply/u);
  assert.equal(linesOf(finished, "A").length, 2);

  // Two Delivered lines agree, so neither is written again.
  const delivered = mainOf("A", "B");
  delivered.serves = "A";
  landBefore(delivered, `Delivered: the site serves ${B}`);
  await delivered.run("A");
  assert.deepEqual(linesOf(delivered, "A"), [
    "Delivered: the site serves A",
    "Delivered: the site serves B",
  ]);
  assert.deepEqual(keeps(delivered), []);
});

test("leaves a newer line on top of its own", async () => {
  const world = mainOf("A");
  world.jobs = switchedOff;
  afterOwnLine(world, () => land(world, NOT_SERVED));
  await world.run("A");
  assert.equal(linesOf(world, "A")[0], NOT_SERVED);
  assert.equal(linesOf(world, "A").length, 2);
  assert.deepEqual(keeps(world), [
    `The commit keeps another line: ${NOT_SERVED}`,
  ]);
});

for (const [own, jobs, other, landed, kept] of [
  ["failed", failedBefore, "finished", FINISHED, true],
  ["failed", failedBefore, "stopped", STOPPED, true],
  ["stopped", stoppedDeploy, "finished", FINISHED, true],
  // The other job keeps this run's line, so it is about to put it back.
  ["stopped", stoppedDeploy, "stopped", STOPPED, false],
  ["switched off", switchedOff, "superseded", SUPERSEDED, false],
  // Either line may replace the other, so the newer one just stands.
  ["failed", failedBefore, "failed", "Not delivered: failed at x", false],
]) {
  test(`${kept ? "names" : "does not name"} a ${other} run's line that lands on a ${own} run's`, async () => {
    const world = mainOf("A");
    world.jobs = jobs;
    afterOwnLine(world, () => land(world, landed));
    await world.run("A");
    assert.equal(linesOf(world, "A")[0], landed);
    assert.equal(linesOf(world, "A").length, 2);
    assert.deepEqual(
      keeps(world),
      kept ? [`The commit keeps another line: ${landed}`] : [],
    );
  });
}

test("leaves its line where another job has written it again", async () => {
  // The other job's line landed on this one, and that job has put this one back.
  const world = mainOf("A");
  world.jobs = switchedOff;
  afterOwnLine(world, (status) => {
    land(world, SUPERSEDED);
    world.write(...status);
  });
  await world.run("A");
  assert.match(linesOf(world, "A")[0], /deploys were switched off$/u);
  assert.equal(linesOf(world, "A").length, 3);
  assert.deepEqual(keeps(world), []);
});

test("does not take a second copy of its own line for another job's", async () => {
  // GitHub stored the first write, but its reply was lost, so the job sent it again.
  const storeTwice = (world) =>
    afterOwnLine(world, (status) => world.write(...status));
  const alone = mainOf("A");
  alone.jobs = stoppedDeploy;
  storeTwice(alone);
  await alone.run("A");
  assert.equal(linesOf(alone, "A").length, 2);
  assert.deepEqual(keeps(alone), []);

  // The second copy is the newest line, even on top of a line that the commit would keep.
  const between = mainOf("A");
  between.jobs = failedBefore;
  afterOwnLine(between, (status) => {
    land(between, FINISHED);
    between.write(...status);
  });
  await between.run("A");
  assert.match(linesOf(between, "A")[0], /^Not delivered: failed at/u);
  assert.equal(linesOf(between, "A").length, 3);
  assert.deepEqual(keeps(between), []);

  const overlapped = mainOf("A");
  overlapped.jobs = failedBefore;
  landBefore(overlapped, FINISHED);
  storeTwice(overlapped);
  await overlapped.run("A");
  assert.equal(linesOf(overlapped, "A")[0], FINISHED);
  assert.equal(linesOf(overlapped, "A").length, 4);
  assert.equal(keeps(overlapped).length, 1);
});

test("keeps a Delivered line that lands before a line is written again", async () => {
  // A failed, and B delivered it, so the job looks at A no more once its own line stands.
  const world = mainOf("A", "B");
  world.jobs = failedBefore;
  await world.run("A");
  world.jobs = finishedDeploy;
  world.serves = "B";
  await world.run("B");
  assert.match(world.records.lags.A, /; carried$/u);

  const text = `Delivered: the site serves ${A}`;
  world.jobs = failedBefore;
  world.beforeWrite = () => {
    land(world, FINISHED);
    world.beforeWrite = () => {
      world.beforeWrite = () => undefined;
      land(world, text);
    };
  };
  await world.run("A");
  assert.equal(linesOf(world, "A")[0], "Delivered: the site serves A");
  assert.deepEqual(keeps(world), [
    "The commit keeps another line: Delivered: the site serves A",
  ]);
});

test("goes by its own writes where a listing does not show them yet", async () => {
  const world = await firstDelivered("X", "A");
  world.time = MINUTE;
  world.serves = "A";
  const { get } = world.statuses;
  world.statuses.get = () => undefined;
  world.write = function write(name, ...status) {
    this.statuses.get = get;
    const written = World.prototype.write.call(this, name, ...status);
    this.statuses.get = () => undefined;
    return written;
  };
  await world.run("A");
  world.statuses.get = get;
  assert.equal(world.records.lines.A, "Delivered: the site serves A");
  assert.equal(world.records.lags.A, "1 min 0 s, ended by a run's own check");
  assert.equal(world.records.site, "A the site serves A");
});

test("records no lag where the start is not known", async () => {
  const world = mainOf("A", "B");
  world.landed = {};
  world.serves = "A";
  await world.run("A");
  assert.deepEqual(world.records.lags, {});
  assert.ok(world.summary.some((line) => /^The lag of A is not/u.test(line)));
});

test("reads a revision only from a whole body that is one commit id", async () => {
  const read = (body) =>
    readRevision(async (url) =>
      Buffer.from(new URL(url).pathname === "/" ? HOME : body),
    );
  for (const body of [A, `${A}\n`]) {
    assert.deepEqual(await read(body), { kind: "commit", id: A });
  }
  for (const body of [
    "",
    `${A}\r\n`,
    `${A}\n\n`,
    `\n${A}`,
    `\ufeff${A}`,
    `${A} x\n`,
    A + A,
    A.slice(1),
    A.toUpperCase(),
    `id ${A}`,
  ]) {
    assert.deepEqual(
      await read(body),
      { kind: "other content" },
      JSON.stringify(body),
    );
  }
  assert.deepEqual(await read(HOME), { kind: "home page" });

  for (const [error, reason] of [
    [new TypeError("fetch failed"), "error"],
    [new DOMException("too late", "TimeoutError"), "timeout"],
  ]) {
    const failing = readRevision(async () => {
      throw error;
    });
    assert.deepEqual(await failing, { kind: "no reply", reason });
  }
});

test("asks git which commit contains which", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "record-delivery-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const origin = join(directory, "origin");
  const clone = join(directory, "clone");
  const git = (cwd, ...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  const commit = (message) => {
    git(origin, "commit", "--quiet", "--allow-empty", "--message", message);
    return git(origin, "rev-parse", "HEAD");
  };
  git(directory, "init", "--quiet", "--initial-branch=main", origin);
  git(origin, "config", "commit.gpgsign", "false");
  const first = commit("first");
  const second = commit("second");
  git(directory, "clone", "--quiet", origin, clone);
  const third = commit("third");

  const repository = gitRepository(clone);
  assert.deepEqual(repository.main(), [first, second]);
  assert.equal(repository.contains(second, first), true);
  assert.equal(repository.contains(first, second), false);
  assert.equal(repository.contains(third, first), false);
  assert.equal(repository.knows(third), false);
  assert.equal(repository.fetchMain(), true);
  assert.equal(repository.contains(third, first), true);
  assert.deepEqual(repository.main(), [first, second, third]);

  // Main lists what landed on it, not the commits that a merge brought with them.
  git(origin, "switch", "--quiet", "--create", "side", first);
  const side = commit("side");
  git(origin, "switch", "--quiet", "main");
  git(origin, "merge", "--quiet", "--no-ff", "--message", "merge", "side");
  assert.equal(repository.fetchMain(), true);
  assert.equal(repository.main().length, 4);
  assert.ok(!repository.main().includes(side));
  assert.equal(repository.contains(repository.main().at(-1), side), true);

  // What git cannot answer is no answer.
  assert.throws(() => repository.contains(third, X), /Could not compare/u);
  assert.throws(() => gitRepository(origin).main(), /Could not list main/u);

  rmSync(origin, { recursive: true });
  assert.equal(repository.fetchMain(), false);
  assert.equal(repository.contains(third, second), true);
});

// A GitHub client whose requests get the given replies, by path.
const clientFor = (reply, now) => {
  const requests = [];
  const waits = [];
  const client = githubClient(
    {
      GITHUB_API_URL: "https://api.example.com",
      GITHUB_GRAPHQL_URL: "https://api.example.com/graphql",
      GITHUB_REPOSITORY: "owner/name",
      GITHUB_RUN_ID: "7",
      GITHUB_TOKEN: "token",
    },
    async (ms) => waits.push(ms),
    async (url, options) => {
      assert.equal(options.headers.Authorization, "Bearer token");
      const body = options.body && JSON.parse(options.body);
      const { pathname, searchParams } = new URL(url);
      requests.push(`${options.method} ${pathname}`);
      const found = await reply(
        pathname.replace("/repos/owner/name", ""),
        Number(searchParams.get("page")),
        body,
        searchParams,
      );
      if (found instanceof Response) return found;
      return typeof found === "number"
        ? new Response("no", { status: found })
        : new Response(
            typeof found === "string" ? found : JSON.stringify(found),
          );
    },
    now,
  );
  return { client, requests, waits };
};

test("takes the newest listing of each job, once all have ended", async () => {
  let polls = 0;
  const job = (name, run_attempt, conclusion) => ({
    name,
    run_attempt,
    conclusion,
  });
  const { client } = clientFor((path, page, body, query) => {
    assert.equal(path, "/actions/runs/7/jobs");
    assert.equal(query.get("filter"), "all");
    polls += 1;
    return {
      jobs: [
        job(VALIDATE_JOB, 1, "success"),
        job(BUILD_JOB, 1, polls === 1 ? null : "success"),
        job(DEPLOY_JOB, 1, "failure"),
        job(DEPLOY_JOB, 2, polls === 2 ? null : "success"),
      ],
    };
  });
  const { validate, build, deploy } = await client.jobs();
  assert.equal(validate.run_attempt, 1);
  assert.equal(build.conclusion, "success");
  assert.equal(deploy.conclusion, "success");
  assert.equal(polls, 3);

  const { client: none } = clientFor(() => ({ jobs: [] }));
  await assert.rejects(none.jobs(), /have not ended/u);
});

test("tries a request again where the failure can pass", async () => {
  const replies = [502, new TypeError("fetch failed"), []];
  const passing = clientFor(() => {
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  });
  assert.deepEqual(await passing.client.statuses(A), []);
  assert.equal(passing.waits.length, 2);

  const refused = clientFor(() => 403);
  await assert.rejects(refused.client.createStatus(A, {}), /HTTP 403/u);
  assert.deepEqual(refused.requests, [`POST /repos/owner/name/statuses/${A}`]);

  const logReplies = [404, "the log"];
  const late = clientFor(() => logReplies.shift());
  assert.equal(await late.client.jobLog(5), "the log");
  assert.equal(await clientFor(() => 410).client.jobLog(5), null);
});

test("waits as GitHub asks when a rate limit is reached", async () => {
  const limit = (status, headers, text = "") =>
    new Response(text, { status, headers });
  const now = () => 1000 * 1000;
  for (const [reply, wait] of [
    [limit(403, { "retry-after": "30" }), 30],
    [limit(429, { "retry-after": "30" }), 30],
    [
      limit(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1090" }),
      91,
    ],
    [limit(403, {}, "You have exceeded a secondary rate limit."), 60],
    [limit(429, {}), 60],
  ]) {
    const replies = [reply, []];
    const { client, waits } = clientFor(() => replies.shift(), now);
    assert.deepEqual(await client.statuses(A), []);
    assert.deepEqual(waits, [wait * 1000]);
  }

  // A wait that the job has no time for ends it, also where the log is asked for.
  const long = clientFor(() => limit(403, { "retry-after": "301" }), now);
  await assert.rejects(long.client.jobLog(5), /HTTP 403/u);
  assert.deepEqual(long.waits, []);
  // All requests share that time.
  const replies = [
    limit(403, { "retry-after": "200" }),
    [],
    limit(403, { "retry-after": "200" }),
  ];
  const often = clientFor(() => replies.shift(), now);
  assert.deepEqual(await often.client.statuses(A), []);
  await assert.rejects(often.client.statuses(A), /HTTP 403/u);
  assert.deepEqual(often.waits, [200 * 1000]);
});

test("reads every page, and only the delivery statuses", async () => {
  const at = "2026-12-26T12:00:00Z";
  const status = (context, description, creator) => ({
    context,
    description,
    target_url: RUN_URL,
    created_at: at,
    ...(creator ? { creator } : {}),
  });
  const node = (context, description) => ({
    context,
    description,
    targetUrl: RUN_URL,
    createdAt: at,
    creator: { __typename: "Bot", login: "github-actions" },
  });
  const first = Array.from({ length: 100 }, () =>
    status("other", null, BOT_CREATOR),
  );
  const { client } = clientFor((path, page, body) => {
    if (path !== "/graphql") {
      return page === 1 ? first : [status("delivery/lag", null, BOT_CREATOR)];
    }
    // Without the links, a settled line would link to the run that settles it.
    assert.match(body.query, /\btargetUrl\b/u);
    const { after } = body.variables;
    return {
      data: {
        repository: {
          object: {
            history: {
              pageInfo: { hasNextPage: after === null, endCursor: "next" },
              nodes: after
                ? [
                    {
                      oid: A,
                      status: {
                        contexts: [
                          node("other", "x"),
                          node("delivery/change", "Delivered: x"),
                        ],
                      },
                    },
                  ]
                : [{ oid: B, status: null }],
            },
          },
        },
      },
    };
  });
  assert.deepEqual(await client.statuses(A), [
    status("delivery/lag", "", BOT_CREATOR),
  ]);
  assert.deepEqual(
    [...(await client.trackedCommits(B))],
    [[A, [status("delivery/change", "Delivered: x")]]],
  );
});

test("takes no part of a GraphQL reply that has errors", async () => {
  const history = { pageInfo: { hasNextPage: false }, nodes: [] };
  const data = { repository: { object: { history } } };
  const reply = (headers, message) =>
    new Response(JSON.stringify({ data, errors: message && [{ message }] }), {
      headers,
    });
  const spent = {
    "x-ratelimit-remaining": "0",
    "x-ratelimit-reset": "1090",
  };
  // GitHub reports a rate limit here with status 200. A good reply can be the last one allowed.
  const replies = [reply(spent, "API rate limit exceeded"), reply(spent)];
  const limited = clientFor(
    () => replies.shift(),
    () => 1000 * 1000,
  );
  assert.equal((await limited.client.trackedCommits(A)).size, 0);
  assert.deepEqual(limited.waits, [91 * 1000]);

  const partial = clientFor(() => reply({}, "Resource limits exceeded"));
  await assert.rejects(partial.client.trackedCommits(A), /Resource limits/u);
  assert.deepEqual(partial.waits, []);
});

test("starts a lag at the merge, or at the push of a commit without one", async () => {
  const pull = (changes) => ({
    merged_at: "2026-12-26T12:06:20Z",
    merge_commit_sha: A,
    base: { ref: "main" },
    ...changes,
  });
  const landed = (pulls, runs = []) =>
    clientFor((path, page, body, query) => {
      if (path.endsWith("/pulls")) return pulls;
      assert.equal(query.get("event"), "push");
      assert.equal(query.get("head_sha"), A);
      return { workflow_runs: runs };
    }).client.landedAt(A);
  const runs = [
    { created_at: "2026-12-26T14:00:00Z" },
    { created_at: "2026-12-26T13:00:00Z" },
  ];
  assert.equal(await landed([pull()]), Date.parse("2026-12-26T12:06:20Z"));
  for (const other of [
    { merged_at: null },
    { merge_commit_sha: X },
    { base: { ref: "other" } },
  ]) {
    assert.equal(
      await landed([pull(other)], runs),
      Date.parse("2026-12-26T13:00:00Z"),
    );
  }
  assert.equal(await landed([]), undefined);
});

const BOT_CREATOR = { login: RUN_ACCOUNT, type: "Bot" };
const OWNER_CREATOR = { login: "owner", type: "User" };
const OTHER_CREATOR = { login: "other-app[bot]", type: "Bot" };

const graphqlCreator = (creator) =>
  creator
    ? {
        __typename: creator.type,
        login:
          creator.type === "Bot"
            ? creator.login.replace(/\[bot\]$/u, "")
            : creator.login,
      }
    : null;

// Run recordRun through the real githubClient against in-memory REST and GraphQL replies.
const liveWorld = (...names) => {
  const byId = new Map(names.map((name) => [idOf(name), name]));
  const stored = new Map();
  let nextId = 1;
  const world = {
    time: 0,
    main: [...names],
    landed: Object.fromEntries(names.map((name) => [name, 0])),
    jobs: finishedDeploy,
    serves: "home page",
    requests: [],
    summary: [],
    write(name, context, state, description, creator, target_url = RUN_URL) {
      const status = {
        id: nextId++,
        context,
        state,
        description,
        target_url,
        created_at: new Date(world.time).toISOString(),
        creator,
      };
      const sha = idOf(name);
      stored.set(sha, [status, ...(stored.get(sha) ?? [])]);
      return status;
    },
    statusesOf(name, context) {
      const wanted = context.toLowerCase();
      return (stored.get(idOf(name)) ?? []).filter(
        (status) => status.context.toLowerCase() === wanted,
      );
    },
    named(text) {
      return text.replace(/[0-9a-f]{40}/gu, (id) => byId.get(id) ?? id);
    },
    async run(name, runUrl = RUN_URL) {
      world.summary = [];
      let clock = world.time;
      const { client, requests } = clientFor((path, page, body) => {
        if (path === "/actions/runs/7/jobs") {
          const { validate, build, deploy } = world.jobs;
          return { jobs: [validate, build, deploy] };
        }
        if (path.endsWith("/logs")) return 410;
        if (path === "/graphql") {
          const selectsCreator =
            /creator\s*\{[^}]*\b__typename\b[^}]*\blogin\b|creator\s*\{[^}]*\blogin\b[^}]*\b__typename\b/u.test(
              body.query,
            );
          const headIndex = world.main.indexOf(byId.get(body.variables.head));
          const commits = world.main.slice(0, headIndex + 1).toReversed();
          return {
            data: {
              repository: {
                object: {
                  history: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: commits.map((commit) => {
                      const newest = new Map();
                      for (const status of stored.get(idOf(commit)) ?? []) {
                        const key = status.context
                          .normalize("NFD")
                          .replace(/\p{Diacritic}/gu, "")
                          .trim()
                          .toLowerCase();
                        if (!newest.has(key)) {
                          newest.set(key, status);
                        }
                      }
                      const contexts = [...newest.values()].map((status) => ({
                        context: status.context,
                        description: status.description,
                        targetUrl: status.target_url,
                        createdAt: status.created_at,
                        ...(selectsCreator
                          ? { creator: graphqlCreator(status.creator) }
                          : {}),
                      }));
                      return {
                        oid: idOf(commit),
                        status: contexts.length > 0 ? { contexts } : null,
                      };
                    }),
                  },
                },
              },
            },
          };
        }
        let match;
        if ((match = /^\/commits\/([0-9a-f]{40})\/statuses$/u.exec(path))) {
          return page === 1 ? (stored.get(match[1]) ?? []) : [];
        }
        if ((match = /^\/statuses\/([0-9a-f]{40})$/u.exec(path))) {
          world.beforeWrite?.(byId.get(match[1]), body);
          const status = {
            id: nextId++,
            ...body,
            created_at: new Date(clock).toISOString(),
            creator: BOT_CREATOR,
          };
          stored.set(match[1], [status, ...(stored.get(match[1]) ?? [])]);
          return status;
        }
        if ((match = /^\/commits\/([0-9a-f]{40})\/pulls$/u.exec(path))) {
          const at = world.landed[byId.get(match[1])];
          return at === undefined
            ? []
            : [
                {
                  merged_at: new Date(at).toISOString(),
                  merge_commit_sha: match[1],
                  base: { ref: "main" },
                },
              ];
        }
        throw new Error(`unexpected path: ${path}`);
      });
      await recordRun({
        sha: idOf(name),
        runUrl,
        github: client,
        git: {
          fetchMain: () => true,
          knows: (id) => byId.has(id),
          contains: (later, earlier) => {
            const after = world.main.indexOf(byId.get(later));
            const before = world.main.indexOf(byId.get(earlier));
            return after >= 0 && before >= 0 && after >= before;
          },
          main: () => world.main.map(idOf),
        },
        get: async (url) =>
          Buffer.from(
            new URL(url).pathname === "/revision.txt" &&
              world.serves !== "home page"
              ? idOf(world.serves)
              : HOME,
          ),
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        say: (text) => world.summary.push(world.named(text)),
      });
      world.requests.push(...requests);
    },
  };
  return world;
};

test("accepts delivery statuses only from the workflow bot and the owner", async () => {
  const at = "2026-12-26T12:00:00Z";
  const restStatus = (id, context, description, creator) => ({
    id,
    context,
    description,
    target_url: RUN_URL,
    created_at: at,
    creator,
  });
  const restList = [
    restStatus(12, "delivery/change", "from bot", BOT_CREATOR),
    restStatus(11, "delivery/change", "from owner", OWNER_CREATOR),
    restStatus(10, "delivery/change", "from owner caps", {
      login: "Owner",
      type: "User",
    }),
    restStatus(9, "delivery/change", "null creator", null),
    restStatus(8, "delivery/change", "user named bot", {
      login: "github-actions",
      type: "User",
    }),
    restStatus(7, "delivery/change", "user with bot suffix", {
      login: RUN_ACCOUNT,
      type: "User",
    }),
    restStatus(6, "delivery/change", "bot without suffix", {
      login: "github-actions",
      type: "Bot",
    }),
    restStatus(5, "delivery/change", "bot named owner", {
      login: "owner",
      type: "Bot",
    }),
    restStatus(4, "delivery/change", "bot named owner suffix", {
      login: "owner[bot]",
      type: "Bot",
    }),
    restStatus(3, "delivery/change", "org named owner", {
      login: "owner",
      type: "Organization",
    }),
    restStatus(2, "delivery/change", "other bot", OTHER_CREATOR),
    restStatus(1, "delivery/change", "other user", {
      login: "other",
      type: "User",
    }),
  ];
  const { client: restClient } = clientFor(() => restList);
  assert.deepEqual(
    (await restClient.statuses(A)).map(({ description }) => description),
    ["from bot", "from owner", "from owner caps"],
  );

  const commits = Array.from({ length: 8 }, (_, index) => idOf(`G${index}`));
  const gqlNode = (context, description, creator) => ({
    context,
    description,
    targetUrl: RUN_URL,
    createdAt: at,
    creator,
  });
  const restByCommit = new Map([
    [
      commits[2],
      [
        restStatus(1, "delivery/change", "user named bot", {
          login: "github-actions",
          type: "User",
        }),
      ],
    ],
    [
      commits[3],
      [
        restStatus(2, "delivery/change", "bot named owner", {
          login: "owner",
          type: "Bot",
        }),
      ],
    ],
    [
      commits[4],
      [
        restStatus(4, "delivery/change", "null on top", null),
        restStatus(3, "delivery/change", "older owner line", OWNER_CREATOR),
      ],
    ],
    [
      commits[5],
      [
        restStatus(6, "delivery/change", "untrusted on top", OTHER_CREATOR),
        restStatus(5, "delivery/change", "older bot line", BOT_CREATOR),
      ],
    ],
    [
      commits[6],
      [
        restStatus(9, "delivery/lag", "untrusted lag", OTHER_CREATOR),
        restStatus(8, "delivery/lag", "trusted lag", BOT_CREATOR),
        restStatus(7, "delivery/change", "trusted change", BOT_CREATOR),
      ],
    ],
    [
      commits[7],
      [
        restStatus(10, "delivery/change", "wrong gql bot login", {
          login: "github-actions",
          type: "Bot",
        }),
      ],
    ],
  ]);
  const { client: gqlClient, requests } = clientFor((path, page, body) => {
    if (path === "/graphql") {
      assert.match(body.query, /\bcreator\s*\{/u);
      assert.match(body.query, /\b__typename\b/u);
      assert.match(body.query, /\blogin\b/u);
      return {
        data: {
          repository: {
            object: {
              history: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    oid: commits[0],
                    status: {
                      contexts: [
                        gqlNode("ci/other", "x", {
                          __typename: "Bot",
                          login: "other-app",
                        }),
                        gqlNode("delivery/change", "bot line", {
                          __typename: "Bot",
                          login: "github-actions",
                        }),
                      ],
                    },
                  },
                  {
                    oid: commits[1],
                    status: {
                      contexts: [
                        gqlNode("delivery/change", "owner line", {
                          __typename: "User",
                          login: "Owner",
                        }),
                      ],
                    },
                  },
                  {
                    oid: commits[2],
                    status: {
                      contexts: [
                        gqlNode("delivery/change", "user named bot", {
                          __typename: "User",
                          login: "github-actions",
                        }),
                      ],
                    },
                  },
                  {
                    oid: commits[3],
                    status: {
                      contexts: [
                        gqlNode("delivery/change", "bot named owner", {
                          __typename: "Bot",
                          login: "owner",
                        }),
                      ],
                    },
                  },
                  {
                    oid: commits[4],
                    status: {
                      contexts: [
                        gqlNode("delivery/change", "null on top", null),
                      ],
                    },
                  },
                  {
                    oid: commits[5],
                    status: {
                      contexts: [
                        gqlNode("delivery/change", "untrusted on top", {
                          __typename: "Bot",
                          login: "other-app",
                        }),
                      ],
                    },
                  },
                  {
                    oid: commits[6],
                    status: {
                      contexts: [
                        gqlNode("delivery/change", "trusted change", {
                          __typename: "Bot",
                          login: "github-actions",
                        }),
                        gqlNode("delivery/lag", "untrusted lag", {
                          __typename: "Bot",
                          login: "other-app",
                        }),
                      ],
                    },
                  },
                  {
                    oid: commits[7],
                    status: {
                      contexts: [
                        gqlNode("delivery/change", "wrong gql bot login", {
                          __typename: "Bot",
                          login: RUN_ACCOUNT,
                        }),
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      };
    }
    const sha = /^\/commits\/([0-9a-f]{40})\/statuses$/u.exec(path)[1];
    return restByCommit.get(sha) ?? [];
  });

  const tracked = await gqlClient.trackedCommits(commits[0]);
  assert.deepEqual(
    [...tracked.entries()].map(([oid, statuses]) => [
      oid,
      statuses.map(({ context, description }) => `${context}:${description}`),
    ]),
    [
      [commits[0], ["delivery/change:bot line"]],
      [commits[1], ["delivery/change:owner line"]],
      [commits[4], ["delivery/change:older owner line"]],
      [commits[5], ["delivery/change:older bot line"]],
      [
        commits[6],
        ["delivery/lag:trusted lag", "delivery/change:trusted change"],
      ],
    ],
  );
  // Only commits with an untrusted delivery/* status on top need a REST listing.
  assert.deepEqual(requests, [
    "POST /graphql",
    ...commits
      .slice(2)
      .map((oid) => `GET /repos/owner/name/commits/${oid}/statuses`),
  ]);
});

test("ignores a planted Delivered line", async () => {
  const world = liveWorld("A", "B");
  world.write("A", "delivery/change", "pending", STOPPED, BOT_CREATOR);
  world.write(
    "B",
    "delivery/change",
    "success",
    `Delivered: the site serves ${B}`,
    OTHER_CREATOR,
  );
  world.write(
    "B",
    "delivery/change",
    "success",
    `Delivered: the site serves ${B}`,
    { login: "github-actions", type: "User" },
  );
  world.jobs = failedBefore;
  await world.run("B");
  assert.match(
    world.statusesOf("B", "delivery/change")[0].description,
    /^Not delivered: failed at Install/u,
  );
  assert.deepEqual(
    world.summary.filter((text) => text.startsWith("The commit keeps")),
    [],
  );
  assert.deepEqual(
    world
      .statusesOf("A", "delivery/change")
      .map(({ description }) => description),
    [STOPPED],
  );
  assert.deepEqual(world.statusesOf("A", "delivery/lag"), []);
  assert.deepEqual(world.statusesOf("B", "delivery/lag"), []);
  assert.deepEqual(world.statusesOf("B", "delivery/site"), []);

  // A planted Delivered line on a later commit also cannot settle an earlier one via GraphQL.
  const carried = liveWorld("A", "B");
  carried.write(
    "B",
    "delivery/change",
    "success",
    `Delivered: the site serves ${B}`,
    OTHER_CREATOR,
  );
  carried.jobs = stoppedDeploy;
  await carried.run("A");
  assert.match(
    carried.statusesOf("A", "delivery/change")[0].description,
    /^Uncertain:/u,
  );
  assert.deepEqual(carried.statusesOf("A", "delivery/lag"), []);
});

test("ignores a planted read time", async () => {
  for (const plantLag of [false, true]) {
    const world = liveWorld("X", "A", "B");
    world.serves = "X";
    await world.run("X");
    Object.assign(world.landed, { A: 5 * MINUTE, B: 5 * MINUTE });
    world.time = 5 * MINUTE;
    world.jobs = stoppedDeploy;
    await world.run("A");

    // An untrusted creator plants an early read time (and optionally a fake lag).
    world.time = 6 * MINUTE;
    world.write(
      "X",
      "delivery/site",
      "success",
      `the site serves ${A}`,
      OTHER_CREATOR,
    );
    world.write(
      "A",
      "delivery/change",
      "pending",
      STOPPED,
      OTHER_CREATOR,
      `${RUN_URL}#saw=${A}@${new Date(6 * MINUTE).toISOString()}`,
    );
    if (plantLag) {
      world.write(
        "A",
        "delivery/lag",
        "success",
        "1 min 0 s, ended by a later read",
        OTHER_CREATOR,
      );
    }

    world.time = 20 * MINUTE;
    world.jobs = finishedDeploy;
    world.serves = "B";
    await world.run("B");
    assert.equal(
      world.named(world.statusesOf("A", "delivery/change")[0].description),
      "Delivered: the site serves B",
    );
    const trustedLags = world
      .statusesOf("A", "delivery/lag")
      .filter(({ creator }) => creator.login === RUN_ACCOUNT);
    assert.deepEqual(
      trustedLags.map(({ description }) => description),
      ["15 min 0 s, ended by a run's own check"],
    );
  }
});

test("reads past an untrusted status on top of a trusted one", async () => {
  // Commit A has only a single delivery/* context; an untrusted status on top must not hide it.
  const world = liveWorld("A", "B");
  world.write("A", "delivery/change", "pending", FINISHED, BOT_CREATOR);
  world.write(
    "A",
    "delivery/change",
    "failure",
    "Not delivered: fake",
    OTHER_CREATOR,
  );
  world.serves = "B";
  await world.run("B");
  assert.equal(
    world.named(world.statusesOf("A", "delivery/change")[0].description),
    "Delivered: the site serves B",
  );
  assert.equal(world.statusesOf("A", "delivery/lag").length, 1);

  // A closed delivered commit hidden by an untrusted status is still the last recorded delivery.
  const hidden = liveWorld("X", "A", "B");
  hidden.serves = "X";
  await hidden.run("X");
  hidden.time = MINUTE;
  hidden.serves = "A";
  await hidden.run("A");
  hidden.write(
    "A",
    "delivery/change",
    "failure",
    "Not delivered: fake",
    OTHER_CREATOR,
  );
  hidden.time = 10 * MINUTE;
  hidden.serves = "X";
  await hidden.run("B");
  assert.equal(
    hidden.named(hidden.statusesOf("A", "delivery/site")[0].description),
    "Differs: the site serves X, last recorded delivery was A",
  );

  // A trusted Delivered line buried by another trusted line is still repaired under an untrusted one.
  const buried = liveWorld("A", "B");
  buried.serves = "A";
  await buried.run("A");
  buried.write(
    "A",
    "delivery/change",
    "failure",
    "Not delivered: x",
    OWNER_CREATOR,
  );
  buried.write(
    "A",
    "delivery/change",
    "failure",
    "Not delivered: fake",
    OTHER_CREATOR,
  );
  buried.jobs = failedBefore;
  await buried.run("B");
  assert.equal(
    buried.named(buried.statusesOf("A", "delivery/change")[0].description),
    "Delivered: the site serves A",
  );
});

test("counts delivery statuses written by hand through the owner's account", async () => {
  const world = liveWorld("X", "A", "B", "C");
  world.write(
    "X",
    "delivery/change",
    "success",
    `Delivered: the site serves ${X}`,
    OWNER_CREATOR,
  );
  world.write(
    "X",
    "delivery/lag",
    "success",
    "0 min 0 s, ended by a later read",
    OWNER_CREATOR,
  );
  Object.assign(world.landed, {
    A: 5 * MINUTE,
    B: 5 * MINUTE,
    C: 5 * MINUTE,
  });
  world.time = 5 * MINUTE;
  world.jobs = stoppedDeploy;
  await world.run("A");

  // The owner records a read of A on X, and later a hand-written delivery of B.
  world.time = 7 * MINUTE;
  world.write(
    "X",
    "delivery/site",
    "success",
    `the site serves ${A}`,
    OWNER_CREATOR,
  );
  world.time = 10 * MINUTE;
  world.write(
    "B",
    "delivery/change",
    "success",
    `Delivered: the site serves ${B}`,
    OWNER_CREATOR,
  );

  world.time = 20 * MINUTE;
  world.jobs = failedBefore;
  await world.run("C");
  assert.equal(
    world.named(world.statusesOf("A", "delivery/change")[0].description),
    "Delivered: the site serves B",
  );
  assert.equal(
    world.statusesOf("A", "delivery/lag")[0].description,
    "2 min 0 s, ended by a later read",
  );
  assert.equal(
    world.statusesOf("B", "delivery/lag")[0].description,
    "5 min 0 s, ended by a later read",
  );
});

test("reads past an untrusted mixed-case delivery context on top of a trusted one", async () => {
  const at = "2026-12-26T12:00:00Z";
  const restStatus = (id, context, description, creator) => ({
    id,
    context,
    description,
    target_url: RUN_URL,
    created_at: at,
    creator,
  });
  const gqlNode = (context, description, creator) => ({
    context,
    description,
    targetUrl: RUN_URL,
    createdAt: at,
    creator,
  });
  const commits = Array.from({ length: 5 }, (_, index) => idOf(`C${index}`));
  const restByCommit = new Map([
    [
      commits[2],
      [
        restStatus(2, "Delivery/change", "untrusted mixed", OTHER_CREATOR),
        restStatus(1, "delivery/change", "trusted lower", BOT_CREATOR),
      ],
    ],
    [
      commits[3],
      [
        restStatus(4, "delivery/change", "untrusted lower", OTHER_CREATOR),
        restStatus(3, "Delivery/Change", "trusted mixed", OWNER_CREATOR),
      ],
    ],
    [
      commits[4],
      [
        restStatus(7, "Delivery/Lag", "untrusted mixed lag", OTHER_CREATOR),
        restStatus(6, "delivery/lag", "trusted lag", BOT_CREATOR),
        restStatus(5, "delivery/change", "trusted change", BOT_CREATOR),
      ],
    ],
  ]);
  const { client, requests } = clientFor((path) => {
    if (path === "/graphql") {
      return {
        data: {
          repository: {
            object: {
              history: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    oid: commits[0],
                    status: {
                      contexts: [
                        gqlNode("DELIVER/change", "unrelated", {
                          __typename: "Bot",
                          login: "other-app",
                        }),
                      ],
                    },
                  },
                  {
                    oid: commits[1],
                    status: {
                      contexts: [
                        gqlNode("Delivery/Change", "trusted mixed", {
                          __typename: "User",
                          login: "owner",
                        }),
                      ],
                    },
                  },
                  {
                    oid: commits[2],
                    status: {
                      contexts: [
                        gqlNode("Delivery/change", "untrusted mixed", {
                          __typename: "Bot",
                          login: "other-app",
                        }),
                      ],
                    },
                  },
                  {
                    oid: commits[3],
                    status: {
                      contexts: [
                        gqlNode("delivery/change", "untrusted lower", {
                          __typename: "Bot",
                          login: "other-app",
                        }),
                      ],
                    },
                  },
                  {
                    oid: commits[4],
                    status: {
                      contexts: [
                        gqlNode("delivery/change", "trusted change", {
                          __typename: "Bot",
                          login: "github-actions",
                        }),
                        gqlNode("Delivery/Lag", "untrusted mixed lag", {
                          __typename: "Bot",
                          login: "other-app",
                        }),
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      };
    }
    const sha = /^\/commits\/([0-9a-f]{40})\/statuses$/u.exec(path)[1];
    return restByCommit.get(sha) ?? [];
  });
  assert.deepEqual(
    (await client.statuses(commits[3])).map(({ description }) => description),
    ["trusted mixed"],
  );
  requests.length = 0;

  const tracked = await client.trackedCommits(commits[0]);
  assert.deepEqual(
    [...tracked.entries()].map(([oid, statuses]) => [
      oid,
      statuses.map(({ context, description }) => `${context}:${description}`),
    ]),
    [
      [commits[1], ["Delivery/Change:trusted mixed"]],
      [commits[2], ["delivery/change:trusted lower"]],
      [commits[3], ["Delivery/Change:trusted mixed"]],
      [
        commits[4],
        ["delivery/lag:trusted lag", "delivery/change:trusted change"],
      ],
    ],
  );
  assert.deepEqual(requests, [
    "POST /graphql",
    ...commits
      .slice(2)
      .map((oid) => `GET /repos/owner/name/commits/${oid}/statuses`),
  ]);

  // End-to-end through the real githubClient: an untrusted "Delivery/change" on top
  // must not drop an unsettled commit or a closed delivered commit from the records.
  const unsettled = liveWorld("A", "B");
  unsettled.write("A", "delivery/change", "pending", FINISHED, BOT_CREATOR);
  unsettled.write(
    "A",
    "Delivery/change",
    "failure",
    "Not delivered: fake",
    OTHER_CREATOR,
  );
  unsettled.serves = "B";
  await unsettled.run("B");
  assert.equal(
    unsettled.named(
      unsettled.statusesOf("A", "delivery/change")[0].description,
    ),
    "Delivered: the site serves B",
  );
  assert.equal(unsettled.statusesOf("A", "delivery/lag").length, 1);

  const hidden = liveWorld("X", "A", "B");
  hidden.serves = "X";
  await hidden.run("X");
  hidden.time = MINUTE;
  hidden.serves = "A";
  await hidden.run("A");
  hidden.write(
    "A",
    "DELIVERY/CHANGE",
    "failure",
    "Not delivered: fake",
    OTHER_CREATOR,
  );
  hidden.write(
    "A",
    "Delivery/Lag",
    "success",
    "0 min 0 s, ended by a later read",
    OTHER_CREATOR,
  );
  hidden.time = 10 * MINUTE;
  hidden.serves = "X";
  await hidden.run("B");
  assert.equal(
    hidden.named(hidden.statusesOf("A", "delivery/site")[0].description),
    "Differs: the site serves X, last recorded delivery was A",
  );
  const trustedLags = hidden
    .statusesOf("A", "delivery/lag")
    .filter(({ creator }) => creator.login === RUN_ACCOUNT);
  assert.equal(trustedLags.length, 1);
});

test("counts trusted delivery contexts spelled with other case as the same context", async () => {
  const world = liveWorld("W", "X", "A", "B", "C");
  world.write(
    "W",
    "Delivery/Change",
    "success",
    `Delivered: the site serves ${idOf("W")}`,
    OWNER_CREATOR,
  );
  world.write(
    "W",
    "Delivery/Lag",
    "success",
    "0 min 0 s, ended by a later read",
    OWNER_CREATOR,
  );
  world.time = MINUTE;
  world.write(
    "X",
    "Delivery/change",
    "success",
    `Delivered: the site serves ${X}`,
    OWNER_CREATOR,
  );
  world.write(
    "X",
    "DELIVERY/LAG",
    "success",
    "0 min 0 s, ended by a later read",
    OWNER_CREATOR,
  );
  Object.assign(world.landed, {
    A: 5 * MINUTE,
    B: 5 * MINUTE,
    C: 5 * MINUTE,
  });
  world.time = 5 * MINUTE;
  world.jobs = stoppedDeploy;
  await world.run("A");

  world.time = 7 * MINUTE;
  world.write(
    "X",
    "Delivery/Site",
    "success",
    `the site serves ${A}`,
    OWNER_CREATOR,
  );
  world.time = 10 * MINUTE;
  world.write(
    "B",
    "DELIVERY/Change",
    "success",
    `Delivered: the site serves ${B}`,
    OWNER_CREATOR,
  );

  world.requests = [];
  world.time = 20 * MINUTE;
  world.jobs = failedBefore;
  await world.run("C");
  assert.equal(
    world.named(world.statusesOf("A", "delivery/change")[0].description),
    "Delivered: the site serves B",
  );
  assert.equal(
    world.statusesOf("A", "delivery/lag")[0].description,
    "2 min 0 s, ended by a later read",
  );
  assert.equal(
    world.statusesOf("B", "delivery/lag")[0].description,
    "5 min 0 s, ended by a later read",
  );
  assert.equal(world.statusesOf("W", "delivery/lag").length, 1);
  assert.equal(world.statusesOf("X", "delivery/lag").length, 1);
  assert.ok(
    !world.requests.includes(
      `GET /repos/owner/name/commits/${idOf("W")}/statuses`,
    ),
  );

  // A trusted Delivered line spelled with other case is repaired when buried.
  const buried = liveWorld("A", "B");
  buried.write(
    "A",
    "Delivery/Change",
    "success",
    `Delivered: the site serves ${A}`,
    OWNER_CREATOR,
  );
  buried.write(
    "A",
    "delivery/change",
    "failure",
    "Not delivered: x",
    OWNER_CREATOR,
  );
  buried.jobs = failedBefore;
  await buried.run("B");
  assert.equal(
    buried.named(buried.statusesOf("A", "delivery/change")[0].description),
    "Delivered: the site serves A",
  );

  // A trusted mixed-case line landing concurrently during writeLine is still kept.
  const raced = liveWorld("A");
  raced.jobs = failedBefore;
  raced.beforeWrite = () => {
    raced.beforeWrite = undefined;
    raced.write(
      "A",
      "Delivery/change",
      "pending",
      FINISHED,
      OWNER_CREATOR,
      `${RUN_URL}/other`,
    );
  };
  await raced.run("A");
  assert.equal(
    raced.statusesOf("A", "delivery/change")[0].description,
    FINISHED,
  );
  assert.deepEqual(
    raced.summary.filter((text) => text.startsWith("The commit keeps")),
    [`The commit keeps another line: ${FINISHED}`],
  );
});

test("reads past untrusted non-plain contexts on top of trusted statuses", async () => {
  for (const untrustedContext of [
    "délivery/change",
    "delivery/change ",
    " delivery/change",
  ]) {
    const unsettled = liveWorld("A", "B");
    unsettled.write("A", "delivery/change", "pending", FINISHED, BOT_CREATOR);
    unsettled.write(
      "A",
      untrustedContext,
      "failure",
      "Not delivered: fake",
      OTHER_CREATOR,
    );
    unsettled.serves = "B";
    await unsettled.run("B");
    assert.equal(
      unsettled.named(
        unsettled.statusesOf("A", "delivery/change")[0].description,
      ),
      "Delivered: the site serves B",
      untrustedContext,
    );
    assert.equal(
      unsettled.statusesOf("A", "delivery/lag").length,
      1,
      untrustedContext,
    );

    const hidden = liveWorld("X", "A", "B");
    hidden.serves = "X";
    await hidden.run("X");
    hidden.time = MINUTE;
    hidden.serves = "A";
    await hidden.run("A");
    hidden.write(
      "A",
      untrustedContext,
      "failure",
      "Not delivered: fake",
      OTHER_CREATOR,
    );
    hidden.requests = [];
    hidden.time = 10 * MINUTE;
    hidden.serves = "X";
    await hidden.run("B");
    assert.ok(
      hidden.requests.includes(`GET /repos/owner/name/commits/${A}/statuses`),
      untrustedContext,
    );
    assert.equal(
      hidden.named(hidden.statusesOf("A", "delivery/site")[0].description),
      "Differs: the site serves X, last recorded delivery was A",
      untrustedContext,
    );
  }
});

test("reads the full list for suspect untrusted contexts, not plain other ones", async () => {
  const world = liveWorld("U", "T", "F", "A", "B");
  world.write("U", "ci/build", "success", "passed", OTHER_CREATOR);
  world.write("T", "ci/build ", "success", "passed", OTHER_CREATOR);
  world.write(
    "F",
    "délivery/change",
    "success",
    `Delivered: the site serves ${idOf("F")}`,
    OTHER_CREATOR,
  );
  world.write(
    "A",
    "delivery/change",
    "success",
    `Delivered: the site serves ${A}`,
    BOT_CREATOR,
  );
  world.write(
    "A",
    "delivery/lag",
    "success",
    "0 min 0 s, ended by a run's own check",
    BOT_CREATOR,
  );
  world.write("A", "ci/build", "success", "passed", OTHER_CREATOR);
  world.requests = [];
  world.jobs = failedBefore;
  await world.run("B");

  // Plain other untrusted contexts cause no full-list read.
  assert.ok(
    !world.requests.includes(
      `GET /repos/owner/name/commits/${idOf("U")}/statuses`,
    ),
  );
  assert.ok(
    !world.requests.includes(`GET /repos/owner/name/commits/${A}/statuses`),
  );

  // Untrusted contexts with trailing spaces or non-ASCII characters trigger a full-list
  // read, and commits with no trusted delivery statuses stay untracked.
  for (const name of ["T", "F"]) {
    const sha = idOf(name);
    const url = `GET /repos/owner/name/commits/${sha}/statuses`;
    assert.deepEqual(
      world.requests.filter((request) => request === url),
      [url],
      name,
    );
    assert.ok(
      !world.requests.includes(`GET /repos/owner/name/commits/${sha}/pulls`),
      name,
    );
    assert.equal(world.statusesOf(name, "delivery/lag").length, 0, name);
  }
});
