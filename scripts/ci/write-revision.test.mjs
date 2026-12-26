import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { buildRevision, writeRevision } from "./write-revision.mjs";

const revision = "0123456789abcdef0123456789abcdef01234567";
const head = "89abcdef0123456789abcdef0123456789abcdef";

test("prefers GITHUB_SHA to the checked-out commit", () => {
  assert.equal(
    buildRevision({ GITHUB_SHA: revision }, () => head),
    revision,
  );
});

test("uses the checked-out commit when GITHUB_SHA is unset", () => {
  assert.equal(
    buildRevision({}, () => head),
    head,
  );
});

test("rejects anything other than a full lowercase commit identifier", () => {
  for (const invalid of [
    "",
    "main",
    revision.slice(0, 7),
    revision.toUpperCase(),
    `${revision}0`,
    `${revision}\n`,
    ` ${revision}`,
  ]) {
    assert.throws(
      () => buildRevision({ GITHUB_SHA: invalid }, () => head),
      /40 lowercase hexadecimal/u,
    );
    assert.throws(
      () => buildRevision({}, () => invalid),
      /40 lowercase hexadecimal/u,
    );
  }
});

test("writes the revision and one line feed to an existing directory only", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "write-revision-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  writeRevision(pathToFileURL(`${directory}/`), revision);
  assert.equal(
    readFileSync(join(directory, "revision.txt"), "utf8"),
    `${revision}\n`,
  );

  const missing = join(directory, "missing");
  assert.throws(
    () => writeRevision(pathToFileURL(`${missing}/`), revision),
    /does not exist/u,
  );
  assert.equal(existsSync(missing), false);
});
