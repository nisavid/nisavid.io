import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { predeploy } from "./functions-predeploy.mjs";

const functions = (t, { lib = true, expected = "{}\n" } = {}) => {
  const source = mkdtempSync(join(tmpdir(), "functions-"));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  writeFileSync(join(source, "functions.expected.yaml"), expected);
  if (lib) {
    mkdirSync(join(source, "lib"));
    writeFileSync(join(source, "lib/index.js"), "code\n");
  }
  return source;
};
const runs = (source, prebuilt) => {
  const ran = [];
  predeploy(source, prebuilt, (script) => ran.push(script));
  return ran;
};
const manifest = (source) => join(source, "functions.yaml");

test("lints and builds where nothing was built before", (t) => {
  assert.deepEqual(runs(functions(t), false), ["lint", "build"]);
});

test("refuses to build beside a description that would replace the code's", (t) => {
  const source = functions(t);
  symlinkSync("nowhere", manifest(source));
  assert.throws(() => runs(source, false), /functions\.yaml exists/u);
});

test("takes prebuilt functions only with the committed description", (t) => {
  const source = functions(t);
  writeFileSync(manifest(source), "{}\n");
  assert.deepEqual(runs(source, true), []);

  for (const spoil of [
    () => undefined,
    (path) => writeFileSync(path, "{} \n"),
    (path) => mkdirSync(path),
    (path) => symlinkSync("functions.expected.yaml", path),
  ]) {
    const other = functions(t);
    spoil(manifest(other));
    assert.throws(() => runs(other, true), /must be a file equal to/u);
  }

  const unbuilt = functions(t, { lib: false });
  writeFileSync(manifest(unbuilt), "{}\n");
  assert.throws(() => runs(unbuilt, true), /not built/u);
});
