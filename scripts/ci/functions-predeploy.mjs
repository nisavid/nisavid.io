/**
 * The Functions predeploy hook. On its own it lints and builds the functions.
 * With FIREBASE_PREBUILT=1 it takes the files as they are, and refuses unless
 * they are built and described by the committed expected file.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const stat = (path) => lstatSync(path, { throwIfNoEntry: false });

/**
 * Prepare the functions for a deploy.
 * @param {string} source - The functions folder.
 * @param {boolean} prebuilt - Whether the files were built before this deploy.
 * @param {(script: string) => void} run - Runs a script of the functions package.
 */
export function predeploy(source, prebuilt, run) {
  const manifest = join(source, "functions.yaml");
  if (!prebuilt) {
    if (stat(manifest)) {
      throw new Error(
        "functions/functions.yaml exists, and would describe this deploy in place of the code. Remove it.",
      );
    }
    run("lint");
    run("build");
    return;
  }
  if (!stat(join(source, "lib/index.js"))?.isFile()) {
    throw new Error("The functions are not built: functions/lib/index.js");
  }
  if (
    !stat(manifest)?.isFile() ||
    !readFileSync(manifest).equals(
      readFileSync(join(source, "functions.expected.yaml")),
    )
  ) {
    throw new Error(
      "functions/functions.yaml must be a file equal to functions/functions.expected.yaml.",
    );
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const source = fileURLToPath(new URL("../../functions", import.meta.url));
  predeploy(source, process.env.FIREBASE_PREBUILT === "1", (script) => {
    const { status } = spawnSync("pnpm", ["--prefix", source, "run", script], {
      stdio: "inherit",
    });
    if (status !== 0) process.exit(status ?? 1);
  });
}
