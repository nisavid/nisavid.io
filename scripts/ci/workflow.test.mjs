import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import test from "node:test";

import { BUILD_JOB, DEPLOY_JOB, VALIDATE_JOB } from "./delivery-rules.mjs";

// The YAML reader that firebase-tools brings.
const { resolve } = createRequire(import.meta.url);
const require = createRequire(
  `${dirname(resolve("firebase-tools/package.json"))}/`,
);
const read = (path) =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const workflow = require("yaml").parse(
  read(".github/workflows/firebase-deploy.yml"),
);
const { validate, build, deploy } = workflow.jobs;

const publicValues = [
  "FIREBASE_API_KEY",
  "FIREBASE_AUTH_DOMAIN",
  "FIREBASE_PROJECT_ID",
  "FIREBASE_STORAGE_BUCKET",
  "FIREBASE_MESSAGING_SENDER_ID",
  "FIREBASE_APP_ID",
  "FIREBASE_MEASUREMENT_ID",
  "FIREBASE_RECAPTCHA_SITE_KEY",
];
const current = "steps.current-main.outputs.deploy == 'true'";
const words = (run) => run.trim().split(/\s+/u).join(" ");

test("the jobs carry the names the delivery records look for", () => {
  assert.equal(validate.name, VALIDATE_JOB);
  assert.equal(build.name, BUILD_JOB);
  assert.equal(deploy.name, DEPLOY_JOB);
});

test("only the deploy job has the id-token permission", () => {
  assert.deepEqual(workflow.permissions, { contents: "read" });
  for (const [name, job] of Object.entries(workflow.jobs)) {
    assert.equal(
      job.permissions?.["id-token"],
      name === "deploy" ? "write" : undefined,
      name,
    );
  }
  assert.deepEqual(deploy.permissions, {
    contents: "read",
    "id-token": "write",
  });
});

test("the build job is given the public web values and no others", () => {
  assert.deepEqual(build.permissions, { contents: "read" });
  assert.deepEqual(build.environment, {
    name: "firebase-production",
    deployment: false,
  });
  assert.deepEqual(
    build.env,
    Object.fromEntries(
      publicValues.map((name) => [name, `\${{ vars.${name} }}`]),
    ),
  );
  const named = JSON.stringify(build).matchAll(/(?:vars|secrets)\.(\w+)/gu);
  assert.deepEqual(
    [...named].map(([, name]) => name).sort(),
    ["FIREBASE_DEPLOY_ENABLED", ...publicValues].sort(),
  );
  assert.equal(build.if, deploy.if);
});

test("the build job passes on a digest of the web values it read", () => {
  assert.equal(
    build.outputs["settings-sha256"],
    "${{ steps.settings.outputs.settings-sha256 }}",
  );
  assert.equal(
    build.steps.find((step) => step.id === "settings").run,
    "node scripts/ci/firebase-env.mjs --public",
  );
});

const superseded = String.raw`
current_main="$(git ls-remote --exit-code origin refs/heads/main | cut -f 1)"
if [ "$current_main" = "$GITHUB_SHA" ]; then
  echo 'deploy=true' >> "$GITHUB_OUTPUT"
else
  echo 'deploy=false' >> "$GITHUB_OUTPUT"
  echo '### Deployment skipped: a newer commit is on main' >> "$GITHUB_STEP_SUMMARY"
  echo 'The workflow for the current main commit will deploy after its checks pass.' >> "$GITHUB_STEP_SUMMARY"
fi
`;

// A change to what the deploy job runs is a change to this list.
test("the deploy job runs exactly these steps", () => {
  // Everything about the job but its steps, which follow.
  const { steps, ...job } = deploy;
  assert.deepEqual(job, {
    name: DEPLOY_JOB,
    needs: ["validate", "build"],
    if: "github.ref == 'refs/heads/main' && github.event_name != 'pull_request' && vars.FIREBASE_DEPLOY_ENABLED == 'true'",
    "runs-on": "ubuntu-latest",
    "timeout-minutes": 40,
    environment: { name: "firebase-production", url: "https://nisavid.io" },
    concurrency: { group: "firebase-production", "cancel-in-progress": false },
    permissions: { contents: "read", "id-token": "write" },
    env: Object.fromEntries(
      [
        "FIREBASE_API_KEY",
        "FIREBASE_AUTH_DOMAIN",
        "FIREBASE_PROJECT_ID",
        "FIREBASE_STORAGE_BUCKET",
        "FIREBASE_MESSAGING_SENDER_ID",
        "FIREBASE_APP_ID",
        "FIREBASE_MEASUREMENT_ID",
        "FIREBASE_RECAPTCHA_SITE_KEY",
        "FIREBASE_FUNCTIONS_SENDER",
        "FIREBASE_FUNCTIONS_TO",
        "FIREBASE_FUNCTIONS_APP_CHECK_DIAGNOSTICS_UNTIL",
        "GCP_WORKLOAD_IDENTITY_PROVIDER",
        "GCP_DEPLOY_SERVICE_ACCOUNT",
      ].map((name) => [name, `\${{ vars.${name} }}`]),
    ),
  });
  assert.deepEqual(workflow.env, { CI: "true", HUSKY: "0" });
  assert.deepEqual(workflow.defaults, { run: { shell: "bash" } });
  assert.deepEqual(
    steps.map((step) => (step.run ? { ...step, run: words(step.run) } : step)),
    [
      {
        uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
        with: { "persist-credentials": false },
      },
      {
        uses: "pnpm/action-setup@ea17c68df8912ef543352723c149a84f56e3d413",
        with: { version: "9.15.9" },
      },
      {
        uses: "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
        with: { "node-version": "22", "package-manager-cache": false },
      },
      {
        name: "Validate production configuration",
        run: "node scripts/ci/firebase-env.mjs",
      },
      {
        name: "Install deployment tools",
        run: "pnpm install --frozen-lockfile --ignore-scripts",
      },
      {
        name: "Download the built files",
        uses: "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333",
        with: {
          "artifact-ids": "${{ needs.build.outputs.artifact-id }}",
          path: "${{ runner.temp }}/received",
        },
      },
      {
        name: "Unpack the built files",
        env: { SITE_SHA256: "${{ needs.build.outputs.sha256 }}" },
        run: 'node scripts/ci/handover.mjs unpack "$RUNNER_TEMP/received/site.tar" "$SITE_SHA256"',
      },
      {
        name: "Skip commits superseded on main",
        id: "current-main",
        run: words(superseded),
      },
      {
        name: "Check that the web settings match the build",
        if: current,
        env: {
          SETTINGS_SHA256: "${{ needs.build.outputs.settings-sha256 }}",
        },
        run: 'node scripts/ci/firebase-env.mjs --same-settings "$SETTINGS_SHA256"',
      },
      {
        name: "Write Functions parameters",
        if: current,
        run: "node scripts/ci/firebase-env.mjs --write-functions-env",
      },
      {
        name: "Add the function description",
        if: current,
        run: "cp functions/functions.expected.yaml functions/functions.yaml",
      },
      {
        name: "Check the built site",
        if: current,
        run: "node scripts/ci/check-hosting-dir.mjs",
      },
      {
        name: "Authenticate to Google Cloud",
        if: current,
        uses: "google-github-actions/auth@7c6bc770dae815cd3e89ee6cdf493a5fab2cc093",
        with: {
          project_id: "xenon-sentry-395319",
          workload_identity_provider:
            "${{ vars.GCP_WORKLOAD_IDENTITY_PROVIDER }}",
          service_account: "${{ vars.GCP_DEPLOY_SERVICE_ACCOUNT }}",
        },
      },
      {
        name: "Deploy Hosting and Functions",
        if: current,
        env: {
          FIREBASE_PREBUILT: "1",
          DEBUG: "",
          GOOGLE_SDK_NODE_LOGGING: "",
          NODE_DEBUG: "",
        },
        run: "pnpm exec firebase deploy --project xenon-sentry-395319 --only hosting,functions --non-interactive",
      },
      {
        name: "Remove Functions parameter file",
        if: "always()",
        run: "rm -f functions/.env.xenon-sentry-395319",
      },
    ],
  );
});
