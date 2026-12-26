import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import plugin from "../../parcel-transformer-elm-svg-modules.cjs";

// Where @parcel/plugin keeps the functions that Parcel calls.
const { transform } = plugin[Symbol.for("parcel-plugin-config")];

const goodSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0h1v1z"/></svg>';
const badSvg = "<svg><broken";

/**
 * Run the transformer over one module for each given set of SVG files.
 * @param {import("node:test").TestContext} t - Test that owns the files.
 * @param {Record<string, Record<string, string | null>>} sets - SVG contents
 *   by file name, by module name.  Null makes a folder, which cannot be read.
 * @returns {object} The run and what it watched, logged, and may have written.
 */
function run(t, sets) {
  const root = mkdtempSync(join(tmpdir(), "elm-svg-modules-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const config = Object.entries(sets).map(([name, files]) => {
    const dir = join(root, name);
    mkdirSync(dir);
    for (const [file, content] of Object.entries(files)) {
      if (content === null) {
        mkdirSync(join(dir, file));
      } else {
        writeFileSync(join(dir, file), content);
      }
    }
    return {
      inputSvgs: `${dir}/*.svg`,
      outputModuleName: name,
      outputModuleDir: join(root, "out"),
    };
  });

  const watched = { created: [], changed: [] };
  const logged = { info: [], warn: [], verbose: [] };
  const done = transform({
    config,
    asset: {
      invalidateOnFileCreate: ({ glob }) => watched.created.push(glob),
      invalidateOnFileChange: (path) => watched.changed.push(path),
    },
    logger: Object.fromEntries(
      Object.keys(logged).map((level) => [
        level,
        ({ message }) => logged[level].push(message),
      ]),
    ),
  });

  const output = (name) => join(root, "out", `${name}.elm`);
  return { config, done, watched, logged, output, root };
}

/**
 * Undo the Markdown escaping of a diagnostic message.
 * @param {string} message - Escaped message.
 * @returns {string} Plain message.
 */
const plain = (message) => message.replace(/\\(.)/g, "$1");

/**
 * Assert that a run fails, and return its diagnostics.
 * @param {Promise<unknown>} done - The run.
 * @returns {Promise<{ message: string }[]>} Its diagnostics.
 */
async function diagnosticsOf(done) {
  let diagnostics;
  await assert.rejects(done, (error) => {
    diagnostics = error.diagnostics;
    return Array.isArray(diagnostics);
  });
  return diagnostics;
}

const generatedLines = (logged) =>
  logged.info.filter((message) => message.startsWith("Generated"));

test("writes a module and reports it", async (t) => {
  const { done, logged, output } = run(t, { Good: { "a.svg": goodSvg } });

  await done;

  assert.match(readFileSync(output("Good"), "utf-8"), /module Good/);
  assert.deepEqual(generatedLines(logged), ["Generated 1 module(s)"]);
});

test("fails on every module that cannot be generated", async (t) => {
  const { config, done, logged, output } = run(t, {
    Malformed: { "a.svg": badSvg },
    Good: { "a.svg": goodSvg },
    Unreadable: { "a.svg": null },
  });

  const diagnostics = await diagnosticsOf(done);

  assert.equal(diagnostics.length, 2);
  const [malformed, unreadable] = diagnostics.map(({ message }) =>
    plain(message),
  );
  assert.ok(
    malformed.startsWith(
      `Failed to generate Malformed from ${config[0].inputSvgs}: `,
    ),
  );
  assert.doesNotMatch(malformed, /: (undefined)?$/);
  assert.ok(
    unreadable.startsWith(
      `Failed to generate Unreadable from ${config[2].inputSvgs}: `,
    ),
  );
  assert.match(unreadable, /EISDIR/);
  assert.equal(existsSync(output("Malformed")), false);
  assert.match(readFileSync(output("Good"), "utf-8"), /module Good/);
  assert.deepEqual(generatedLines(logged), []);
});

test("watches the SVGs of a module that fails", async (t) => {
  const { config, done, watched, root } = run(t, {
    Malformed: { "a.svg": badSvg },
  });

  await diagnosticsOf(done);

  assert.deepEqual(watched.created, [config[0].inputSvgs]);
  assert.deepEqual(watched.changed, [join(root, "Malformed", "a.svg")]);
});

test("warns, without failing, when a pattern matches nothing", async (t) => {
  const { config, done, watched, logged, output } = run(t, { Empty: {} });

  await done;

  assert.equal(logged.warn.length, 1);
  assert.deepEqual(watched.created, [config[0].inputSvgs]);
  assert.equal(existsSync(output("Empty")), false);
  assert.deepEqual(generatedLines(logged), ["Generated 0 module(s)"]);
});
