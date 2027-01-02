import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { pack, unpack } from "./handover.mjs";

const revision = "0123456789abcdef0123456789abcdef01234567";
const built = {
  "dist/index.html": "page\n",
  "dist/assets/app.js": "app\n",
  "dist/.well-known/security.txt": "contact\n",
  "dist/revision.txt": `${revision}\n`,
  "functions/lib/index.js": "code\n",
  "functions/lib/index.js.map": "map\n",
  "functions/lib/nested/more.js": "more\n",
};

const folder = (t) => {
  const path = mkdtempSync(join(tmpdir(), "handover-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
};
const write = (root, files) => {
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
  return root;
};
const sha256 = (file) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");
// An archive made without pack's care, from whatever the folder holds.
const archiveOf = (t, files, names = ["dist", "functions/lib"], link) => {
  const root = write(folder(t), files);
  if (link) symlinkSync(link[1], join(root, link[0]));
  const archive = join(folder(t), "site.tar");
  execFileSync("tar", ["-cf", archive, "-C", root, "--", ...names]);
  return archive;
};

test("hands over the built site and the compiled functions, and nothing else", (t) => {
  const source = write(folder(t), {
    ...built,
    "functions/.env.project": "TO=private\n",
    "functions/lib/notes.txt": "not compiled\n",
    "functions/src/index.ts": "source\n",
  });
  const archive = join(folder(t), "site.tar");
  const packed = pack(archive, source);
  assert.equal(packed, sha256(archive));

  const checkout = folder(t);
  unpack(archive, packed, checkout, revision);
  const found = execFileSync("find", [".", "-type", "f"], {
    cwd: checkout,
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .map((path) => path.slice(2))
    .sort();
  assert.deepEqual(found, Object.keys(built).sort());
  for (const [path, contents] of Object.entries(built)) {
    assert.equal(readFileSync(join(checkout, path), "utf8"), contents);
  }
});

test("packs only a site that passes the check and functions that are built", (t) => {
  const archive = join(folder(t), "site.tar");
  assert.throws(
    () => pack(archive, write(folder(t), { ...built, "dist/.env": "x\n" })),
    /hidden path/u,
  );
  const unbuilt = write(folder(t), {
    "dist/index.html": "page\n",
    "functions/lib/other.js": "code\n",
  });
  assert.throws(() => pack(archive, unbuilt), /functions are not built/u);
});

test("takes only the archive it was told of", (t) => {
  const archive = archiveOf(t, built);
  const checkout = folder(t);
  assert.throws(
    () => unpack(archive, "0".repeat(64), checkout, revision),
    /not the one that was packed/u,
  );
  assert.throws(
    () => unpack(archive, "", checkout, revision),
    /not the one that was packed/u,
  );
  assert.equal(existsSync(join(checkout, "dist")), false);
});

test("refuses an archive that holds anything else, and writes nothing", (t) => {
  for (const [archive, message] of [
    [archiveOf(t, { ...built, "scripts/x.mjs": "x\n" }, ["."]), /lists/u],
    [
      archiveOf(t, { ...built, "functions/package.json": "{}\n" }, [
        "dist",
        "functions/lib",
        "functions/package.json",
      ]),
      /lists/u,
    ],
    [
      archiveOf(
        t,
        built,
        ["dist", "functions/lib"],
        ["dist/link", "/etc/hosts"],
      ),
      /lists/u,
    ],
    [archiveOf(t, { ...built, "dist/.env": "x\n" }), /hidden path/u],
    [
      archiveOf(t, { ...built, "functions/lib/.hidden.js": "x\n" }),
      /compiled functions hold something else/u,
    ],
    [
      archiveOf(t, { ...built, "functions/lib/run.sh": "x\n" }),
      /compiled functions hold something else/u,
    ],
    [
      archiveOf(t, { ...built, "dist/revision.txt": `${"f".repeat(40)}\n` }),
      /not from this commit/u,
    ],
  ]) {
    const checkout = folder(t);
    assert.throws(
      () => unpack(archive, sha256(archive), checkout, revision),
      message,
    );
    assert.equal(existsSync(join(checkout, "dist")), false);
    assert.equal(existsSync(join(checkout, "functions")), false);
  }
});

test("refuses a checkout that already holds built files", (t) => {
  const archive = archiveOf(t, built);
  const checkout = write(folder(t), { "dist/old.html": "old\n" });
  assert.throws(
    () => unpack(archive, sha256(archive), checkout, revision),
    /already holds dist/u,
  );
});
