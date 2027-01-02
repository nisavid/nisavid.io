import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  firebaseEnvironment,
  publicDigest,
  publicEnvironment,
  sameSettings,
} from "./firebase-env.mjs";

const project = "example-project";
const configuration = {
  FIREBASE_API_KEY: "public-api-key",
  FIREBASE_AUTH_DOMAIN: "example-project.firebaseapp.com",
  FIREBASE_PROJECT_ID: project,
  FIREBASE_STORAGE_BUCKET: "example-project.appspot.com",
  FIREBASE_MESSAGING_SENDER_ID: "123456789",
  FIREBASE_APP_ID: "1:123456789:web:example",
  FIREBASE_MEASUREMENT_ID: "G-EXAMPLE",
  FIREBASE_RECAPTCHA_SITE_KEY: "public-site-key",
  GCP_WORKLOAD_IDENTITY_PROVIDER:
    "projects/123456789/locations/global/workloadIdentityPools/github/providers/github",
  GCP_DEPLOY_SERVICE_ACCOUNT:
    "github-deploy@example-project.iam.gserviceaccount.com",
  FIREBASE_FUNCTIONS_SENDER: "contact@example.com",
  FIREBASE_FUNCTIONS_TO: "owner@example.com",
};

test("writes non-secret Functions parameters with diagnostics disabled", () => {
  assert.equal(
    firebaseEnvironment(configuration, project),
    'SENDER="contact@example.com"\nTO="owner@example.com"\nCONTACT_APP_CHECK_DIAGNOSTICS_UNTIL=""\n',
  );
});

test("permits a bounded diagnostic window and preserves expired windows as inactive", () => {
  const now = Date.parse("2026-10-28T18:00:00.000Z");
  for (const until of [
    "2026-10-28T17:00:00.000Z",
    "2026-10-28T18:00:00.000Z",
    "2026-10-28T19:00:00.000Z",
  ]) {
    const output = firebaseEnvironment(
      {
        ...configuration,
        FIREBASE_FUNCTIONS_APP_CHECK_DIAGNOSTICS_UNTIL: until,
      },
      project,
      now,
    );
    assert.ok(
      output.endsWith(`CONTACT_APP_CHECK_DIAGNOSTICS_UNTIL="${until}"\n`),
    );
  }
});

test("rejects malformed, injected, or excessive diagnostic windows", () => {
  const now = Date.parse("2026-10-28T18:00:00.000Z");
  for (const until of [
    "true",
    "2026-02-30T18:00:00.000Z",
    "2026-10-28T19:00:00.001Z",
    "2026-10-28T18:30:00.000Z\nUNEXPECTED=entry",
    "2026-10-28T14:30:00.000-04:00",
  ]) {
    assert.throws(
      () =>
        firebaseEnvironment(
          {
            ...configuration,
            FIREBASE_FUNCTIONS_APP_CHECK_DIAGNOSTICS_UNTIL: until,
          },
          project,
          now,
        ),
      /FIREBASE_FUNCTIONS_APP_CHECK_DIAGNOSTICS_UNTIL/u,
    );
  }
});

test("requires every configuration value before deployment", () => {
  for (const name of Object.keys(configuration)) {
    assert.throws(
      () => firebaseEnvironment({ ...configuration, [name]: " " }, project),
      new RegExp(name),
    );
  }
});

test("rejects deployment to a project other than the committed project", () => {
  assert.throws(
    () =>
      firebaseEnvironment(
        { ...configuration, FIREBASE_PROJECT_ID: "other-project" },
        project,
      ),
    /must match/u,
  );
});

test("rejects multiline configuration and dotenv injection", () => {
  for (const name of Object.keys(configuration)) {
    assert.throws(() =>
      firebaseEnvironment(
        { ...configuration, [name]: "value\nUNEXPECTED=entry" },
        project,
      ),
    );
  }
  assert.throws(() =>
    firebaseEnvironment(
      { ...configuration, FIREBASE_FUNCTIONS_TO: 'owner"@example.com' },
      project,
    ),
  );
});

test("checks a build's configuration from the public values alone", () => {
  const only = Object.fromEntries(
    Object.entries(configuration).filter(
      ([name]) => !/^GCP_|^FIREBASE_FUNCTIONS_/u.test(name),
    ),
  );
  assert.equal(Object.keys(only).length, 8);
  publicEnvironment(only, project);
  for (const name of Object.keys(only)) {
    assert.throws(() => publicEnvironment({ ...only, [name]: "" }, project), {
      message: `${name} must be configured as a nonempty, single line.`,
    });
  }
  assert.throws(
    () => publicEnvironment(only, "another-project"),
    /must match \.firebaserc/u,
  );
});

const webNames = Object.keys(configuration).filter(
  (name) => !/^GCP_|^FIREBASE_FUNCTIONS_/u.test(name),
);
const changed = /web settings changed after the build/u;

test("goes on only where the web settings are the ones the build read", () => {
  const built = publicDigest(configuration);
  sameSettings(configuration, built);
  sameSettings(
    { ...configuration, FIREBASE_FUNCTIONS_TO: "x@example.com" },
    built,
  );
  assert.equal(webNames.length, 8);
  for (const name of webNames) {
    assert.throws(
      () =>
        sameSettings(
          { ...configuration, [name]: `${configuration[name]}x` },
          built,
        ),
      changed,
      name,
    );
  }
  for (const missing of [undefined, ""]) {
    assert.throws(() => sameSettings(configuration, missing), changed);
  }
});

test("passes the digest from the build's command to the deploy's", () => {
  const folder = mkdtempSync(join(tmpdir(), "settings-"));
  try {
    const output = join(folder, "output");
    const script = fileURLToPath(new URL("firebase-env.mjs", import.meta.url));
    const { projects } = JSON.parse(
      readFileSync(new URL("../../.firebaserc", import.meta.url), "utf8"),
    );
    const env = {
      ...configuration,
      FIREBASE_PROJECT_ID: projects.default,
      GITHUB_OUTPUT: output,
    };
    const run = (args, more = {}) =>
      execFileSync(process.execPath, [script, ...args], {
        env: { ...env, ...more },
        stdio: "pipe",
      });
    run(["--public"]);
    const [, built] = /^settings-sha256=([0-9a-f]{64})\n$/u.exec(
      readFileSync(output, "utf8"),
    );
    run(["--same-settings", built]);
    assert.throws(
      () =>
        run(["--same-settings", built], {
          FIREBASE_RECAPTCHA_SITE_KEY: "another-site-key",
        }),
      (error) =>
        changed.test(String(error.stderr)) &&
        !String(error.stderr).includes("another-site-key"),
    );
    assert.throws(() => run(["--same-settings", ""]));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
