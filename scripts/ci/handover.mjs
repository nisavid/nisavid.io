/**
 * Hand the built files from the job that builds them to the job that deploys
 * them. `pack` writes them to one archive and prints its SHA-256. `unpack`
 * takes an archive with that SHA-256 and puts its files into a checkout that
 * has none of them yet.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { checkHostingDir } from "./check-hosting-dir.mjs";

const SITE = "dist";
const FUNCTIONS = "functions/lib";
const COMPILED = /\.js(?:\.map)?$/u;

const digest = (file) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");

/**
 * List what a folder holds, at any depth.
 * @param {string} root - The folder to walk.
 * @param {string} folder - The folder inside it, or "" for the folder itself.
 * @returns {{path: string, isFile: boolean, isDirectory: boolean}[]} Each entry.
 */
function walk(root, folder = "") {
  return readdirSync(join(root, folder), { withFileTypes: true }).flatMap(
    (entry) => {
      const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
      const found = {
        path,
        isFile: entry.isFile(),
        isDirectory: entry.isDirectory(),
      };
      return found.isDirectory ? [found, ...walk(root, path)] : [found];
    },
  );
}

/**
 * Refuse unpacked files that are not a built site and compiled functions.
 * @param {string} folder - The folder the archive was unpacked into.
 * @param {string} revision - The commit the files must have been built from.
 */
export function checkUnpacked(folder, revision) {
  for (const [path, names] of [
    ["", [SITE, "functions"]],
    ["functions", ["lib"]],
  ]) {
    const found = readdirSync(join(folder, path)).sort();
    if (JSON.stringify(found) !== JSON.stringify([...names].sort())) {
      throw new Error(
        `The built files hold something else: ${JSON.stringify(found)}`,
      );
    }
  }
  checkHostingDir(join(folder, SITE));
  const compiled = join(folder, FUNCTIONS);
  if (!lstatSync(compiled).isDirectory()) {
    throw new Error("The compiled functions are not a folder.");
  }
  for (const { path, isFile, isDirectory } of walk(compiled)) {
    const name = path.split("/").at(-1);
    if (
      name.startsWith(".") ||
      !(isDirectory || (isFile && COMPILED.test(name)))
    ) {
      throw new Error(
        `The compiled functions hold something else: ${JSON.stringify(path)}`,
      );
    }
  }
  const built = readFileSync(join(folder, SITE, "revision.txt"), "utf8");
  if (built !== `${revision}\n`) {
    throw new Error("The built site is not from this commit.");
  }
}

/**
 * Write the built files of a checkout to an archive.
 * @param {string} archive - The archive to write.
 * @param {string} root - The checkout that was built.
 * @returns {string} The archive's SHA-256.
 */
export function pack(archive, root) {
  const compiled = join(root, FUNCTIONS);
  const files = walk(compiled)
    .filter(({ path, isFile }) => isFile && COMPILED.test(path))
    .map(({ path }) => `${FUNCTIONS}/${path}`)
    .sort();
  if (!files.includes(`${FUNCTIONS}/index.js`)) {
    throw new Error("The functions are not built.");
  }
  checkHostingDir(join(root, SITE));
  execFileSync("tar", [
    "--create",
    `--file=${resolve(archive)}`,
    `--directory=${root}`,
    "--",
    SITE,
    ...files,
  ]);
  return digest(archive);
}

/**
 * Put the files of an archive into a checkout.
 * @param {string} archive - The archive to take.
 * @param {string} sha256 - The SHA-256 the archive must have.
 * @param {string} root - The checkout to put the files into.
 * @param {string} revision - The commit the files must have been built from.
 */
export function unpack(archive, sha256, root, revision) {
  if (digest(archive) !== sha256) {
    throw new Error("The archive is not the one that was packed.");
  }
  // A first filter on the listing; the walk after unpacking decides.
  const listed = execFileSync(
    "tar",
    ["--list", "--verbose", `--file=${resolve(archive)}`],
    { encoding: "utf8" },
  );
  for (const line of listed.split("\n").filter(Boolean)) {
    const path = line.split(/\s+/u).slice(5).join(" ");
    if (
      !/^[-d]/u.test(line) ||
      !/^(?:dist\/|functions\/lib\/)/u.test(path) ||
      path.split("/").includes("..")
    ) {
      throw new Error(`The archive lists ${JSON.stringify(line)}`);
    }
  }
  for (const path of [SITE, FUNCTIONS]) {
    if (existsSync(join(root, path))) {
      throw new Error(`The checkout already holds ${path}.`);
    }
  }
  const folder = mkdtempSync(join(tmpdir(), "built-"));
  try {
    execFileSync("tar", [
      "--extract",
      "--no-same-owner",
      `--file=${resolve(archive)}`,
      `--directory=${folder}`,
    ]);
    checkUnpacked(folder, revision);
    for (const path of [SITE, FUNCTIONS]) {
      mkdirSync(join(root, path), { recursive: true });
      cpSync(join(folder, path), join(root, path), { recursive: true });
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

// Real paths, so that running this through a link still works.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const [command, archive, sha256, into] = process.argv.slice(2);
  const checkout = fileURLToPath(new URL("../../", import.meta.url));
  if (command === "pack" && archive) {
    const packed = pack(archive, checkout);
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `sha256=${packed}\n`);
    }
    console.log(packed);
  } else if (command === "unpack" && archive && sha256) {
    unpack(archive, sha256, into ?? checkout, process.env.GITHUB_SHA);
  } else {
    throw new Error(
      "Usage: handover.mjs pack ARCHIVE | unpack ARCHIVE SHA256 [FOLDER]",
    );
  }
}
