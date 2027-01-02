import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkHostingDir, checkPublishedDir } from "./check-hosting-dir.mjs";

const { listFiles } = createRequire(import.meta.url)(
  "firebase-tools/lib/listFiles.js",
);
const { hosting } = JSON.parse(
  readFileSync(new URL("../../firebase.json", import.meta.url), "utf8"),
);

/**
 * Make a temporary site with the given files.
 * @param {object} t - The test context.
 * @param {string[]} files - The paths of the files to write.
 * @returns {{root: string, dist: string}} The temporary folder and the site in it.
 */
function site(t, files) {
  const root = mkdtempSync(join(tmpdir(), "hosting-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dist = join(root, "dist");
  mkdirSync(dist);
  for (const file of files) {
    mkdirSync(dirname(join(dist, file)), { recursive: true });
    writeFileSync(join(dist, file), "content\n");
  }
  return { root, dist };
}

test("accepts ordinary files and a top-level .well-known folder", (t) => {
  const { dist } = site(t, [
    "index.html",
    "assets/app.js",
    ".well-known/security.txt",
    ".well-known/nested/file",
  ]);
  checkHostingDir(dist);
});

test("refuses hidden files and folders, and names the path", (t) => {
  for (const [file, named] of [
    [".env", ".env"],
    ["assets/.secret", "assets/.secret"],
    [".cache/data.json", ".cache"],
    ["assets/.well-known/file", "assets/.well-known"],
    [".well-known-other/file", ".well-known-other"],
    [".well-known/.secret", ".well-known/.secret"],
    [".well-known/.cache/data", ".well-known/.cache"],
  ]) {
    const { dist } = site(t, ["index.html", file]);
    assert.throws(() => checkHostingDir(dist), {
      message: `The built site holds a hidden path: ${JSON.stringify(named)}`,
    });
  }
});

test("refuses a file named .well-known", (t) => {
  const { dist } = site(t, [".well-known"]);
  assert.throws(() => checkHostingDir(dist), /hidden path: "\.well-known"/u);
});

test("refuses a symbolic link wherever it points", (t) => {
  for (const [link, target] of [
    ["inside.html", "index.html"],
    ["outside.txt", "../outside.txt"],
    [".well-known/link", "../index.html"],
    ["assets/dangling", "nowhere"],
  ]) {
    const { root, dist } = site(t, ["index.html"]);
    writeFileSync(join(root, "outside.txt"), "private\n");
    mkdirSync(dirname(join(dist, link)), { recursive: true });
    symlinkSync(target, join(dist, link));
    assert.throws(() => checkHostingDir(dist), {
      message: `The built site holds a symbolic link: ${JSON.stringify(link)}`,
    });
  }
});

test("refuses a site folder that is a link or is missing", (t) => {
  const { root, dist } = site(t, ["index.html"]);
  const link = join(root, "link");
  symlinkSync(dist, link);
  assert.throws(() => checkHostingDir(link), /is not a folder/u);
  assert.throws(() => checkHostingDir(join(root, "missing")), /ENOENT/u);
});

test("refuses anything that is neither a file nor a folder", (t) => {
  const { dist } = site(t, ["index.html"]);
  execFileSync("mkfifo", [join(dist, "pipe")]);
  assert.throws(() => checkHostingDir(dist), {
    message:
      'The built site holds something that is not a file or folder: "pipe"',
  });
});

test("run as a command, checks the site, also through a linked path", (t) => {
  for (const [files, status] of [
    [["index.html"], 0],
    [["index.html", ".env"], 1],
  ]) {
    const { root } = site(t, files);
    const script = join("scripts", "ci", "check-hosting-dir.mjs");
    mkdirSync(dirname(join(root, script)), { recursive: true });
    copyFileSync(
      new URL("check-hosting-dir.mjs", import.meta.url),
      join(root, script),
    );
    const linked = `${root}-linked`;
    symlinkSync(root, linked);
    t.after(() => rmSync(linked, { force: true }));
    for (const from of [root, linked]) {
      for (const [published, expected] of [
        ["", status],
        [join(root, "dist"), status],
        [root, 1],
      ]) {
        const result = spawnSync(process.execPath, [join(from, script)], {
          encoding: "utf8",
          env: { ...process.env, RESOURCE_DIR: published },
        });
        assert.equal(result.status, expected, `${from}: ${result.stderr}`);
      }
    }
  }
});

test("refuses a deploy that would publish another folder", (t) => {
  const { root, dist } = site(t, ["index.html"]);
  checkPublishedDir(dist, undefined);
  checkPublishedDir(dist, dist);
  assert.throws(
    () => checkPublishedDir(dist, root),
    /Hosting would publish another folder/u,
  );
  assert.throws(
    () => checkPublishedDir(dist, join(root, "missing")),
    /ENOENT/u,
  );
});

test("Hosting publishes the folder that is checked", () => {
  assert.equal(hosting.public, "dist");
});

test("static/ holds nothing the check would refuse", () => {
  // The build copies static/ into the site and follows links as it does.
  checkHostingDir(fileURLToPath(new URL("../../static", import.meta.url)));
});

test("a Hosting deploy runs the check itself", () => {
  assert.deepEqual(hosting.predeploy, [
    "node scripts/ci/check-hosting-dir.mjs",
  ]);
});

test("Hosting leaves out hidden files and folders but keeps .well-known", (t) => {
  const { dist } = site(t, [
    "index.html",
    "assets/app.js",
    ".well-known/security.txt",
    ".well-known/.secret",
    ".well-known/.cache/data",
    ".env",
    ".cache/data.json",
    "assets/.cache/nested/data",
    ".well-known-other/file",
  ]);
  assert.deepEqual(listFiles(dist, hosting.ignore).sort(), [
    ".well-known/security.txt",
    "assets/app.js",
    "index.html",
  ]);
});

test("the deploy job checks the site before it signs in", () => {
  const workflow = readFileSync(
    new URL("../../.github/workflows/firebase-deploy.yml", import.meta.url),
    "utf8",
  );
  const deploy = workflow.slice(workflow.indexOf("\n  deploy:\n"));
  const check = deploy.indexOf("node scripts/ci/check-hosting-dir.mjs");
  assert.ok(check > 0);
  assert.ok(check < deploy.indexOf("google-github-actions/auth@"));
  const [step] = deploy
    .slice(deploy.indexOf("- name: Deploy Hosting and Functions\n"))
    .split("\n      - name: ");
  assert.match(step, /firebase deploy/u);
  for (const name of ["DEBUG", "GOOGLE_SDK_NODE_LOGGING", "NODE_DEBUG"]) {
    assert.match(step, new RegExp(`\\n {10}${name}: ""\\n`, "u"));
  }
});
