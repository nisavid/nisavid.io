import assert from "node:assert/strict";
import {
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

import { checkHostingDir } from "./check-hosting-dir.mjs";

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
  assert.match(deploy, /\n {10}DEBUG: ""\n/u);
  assert.match(deploy, /\n {10}GOOGLE_SDK_NODE_LOGGING: ""\n/u);
});
