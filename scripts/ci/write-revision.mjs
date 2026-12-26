import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Find the full identifier of the commit being built.
 * @param {object} env - The build environment.
 * @param {() => string} readHead - Reads the checked-out commit when GITHUB_SHA is unset.
 * @returns {string} The 40-character lowercase commit identifier.
 */
export function buildRevision(env, readHead) {
  const revision = env.GITHUB_SHA ?? readHead();
  if (!/^[0-9a-f]{40}$/u.test(revision)) {
    throw new Error(
      "The build revision must be 40 lowercase hexadecimal characters.",
    );
  }
  return revision;
}

/**
 * Write the revision file into an existing build output directory.
 * @param {URL} dist - The build output directory, with a trailing slash.
 * @param {string} revision - The full commit identifier.
 */
export function writeRevision(dist, revision) {
  if (!existsSync(dist)) {
    throw new Error("dist/ does not exist. Build the site first.");
  }
  writeFileSync(new URL("revision.txt", dist), `${revision}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const root = new URL("../../", import.meta.url);
  const revision = buildRevision(process.env, () =>
    execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: fileURLToPath(root),
      encoding: "utf8",
    }).trimEnd(),
  );
  writeRevision(new URL("dist/", root), revision);
}
