/**
 * Keep functions/functions.expected.yaml equal to the description the compiled
 * functions give of themselves. The deploy job deploys from that file. `check`
 * fails where the two differ; `write` replaces the file.
 */
import { spawn } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const checkout = fileURLToPath(new URL("../../", import.meta.url));

const freePort = () =>
  new Promise((done, failed) => {
    const server = createServer().on("error", failed);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });

/**
 * Ask the compiled functions to describe themselves, as firebase-tools does.
 * @param {string} root - The checkout with built and installed functions.
 * @returns {Promise<object>} The description.
 */
export async function describeFunctions(root) {
  const source = join(root, "functions");
  const { projects } = JSON.parse(
    readFileSync(join(root, ".firebaserc"), "utf8"),
  );
  const port = await freePort();
  const server = spawn(
    join(source, "node_modules/.bin/firebase-functions"),
    [source],
    {
      cwd: source,
      detached: true,
      stdio: ["ignore", "ignore", "inherit"],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        FUNCTIONS_CONTROL_API: "true",
        PORT: String(port),
        GCLOUD_PROJECT: projects.default,
        FIREBASE_CONFIG: JSON.stringify({ projectId: projects.default }),
      },
    },
  );
  try {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if (server.exitCode !== null) break;
      let reply;
      try {
        reply = await fetch(`http://127.0.0.1:${port}/__/functions.yaml`, {
          signal: AbortSignal.timeout(2000),
        });
      } catch {
        await sleep(250);
        continue;
      }
      if (!reply.ok) throw new Error(await reply.text());
      return JSON.parse(await reply.text());
    }
    throw new Error("The compiled functions did not describe themselves.");
  } finally {
    // The command is a shell script that starts node, so end the whole group.
    if (server.exitCode === null) process.kill(-server.pid, "SIGKILL");
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const expected = join(checkout, "functions/functions.expected.yaml");
  const found = await describeFunctions(checkout);
  const written = `${JSON.stringify(found, null, 2)}\n`;
  if (process.argv[2] === "write") {
    writeFileSync(expected, written);
  } else if (process.argv[2] !== "check") {
    throw new Error("Usage: functions-manifest.mjs check|write");
  } else if (
    !isDeepStrictEqual(JSON.parse(readFileSync(expected, "utf8")), found)
  ) {
    console.error(written);
    throw new Error(
      "functions/functions.expected.yaml does not describe the compiled functions. " +
        "Build them, then run: node scripts/ci/functions-manifest.mjs write",
    );
  }
}
