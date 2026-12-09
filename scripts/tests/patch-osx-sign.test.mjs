import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { patchOsxSign } from "../patch-osx-sign.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const patch = path.join(root, "patches/electron-osx-sign-1.3.3.patch");
const dep = "node_modules/@electron/osx-sign";
const util = "dist/cjs/util.js";
const classifier = "node_modules/isbinaryfile/package.json";
function fixture(t) {
  const target = mkdtempSync(path.join(tmpdir(), "goga-sign-walk-"));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  return target;
}
test("pin-checked installer repairs only exact stock code and packaging fails closed without it", (t) => {
  const target = fixture(t);
  for (const rel of ["package.json", util, classifier]) {
    const to = path.join(target, dep, rel);
    mkdirSync(path.dirname(to), { recursive: true });
    copyFileSync(path.join(root, dep, rel), to);
  }
  patchOsxSign(target);
  execFileSync("/usr/bin/patch", ["--batch", "-R", "-p1", "-i", patch], {
    cwd: path.join(target, "node_modules"),
  });
  assert.throws(() => patchOsxSign(target, { check: true }), /npm ci/);
  assert.equal(patchOsxSign(target), "applied");
  assert.equal(patchOsxSign(target), "already-applied");
  assert.equal(patchOsxSign(target, { check: true }), "already-applied");
  const file = path.join(target, dep, util);
  const known = readFileSync(file);
  writeFileSync(file, "unexpected");
  assert.throws(() => patchOsxSign(target), /reviewed/);
  assert.equal(readFileSync(file, "utf8"), "unexpected");
  writeFileSync(file, known);
  writeFileSync(
    path.join(target, dep, classifier),
    '{"name":"isbinaryfile","version":"99"}',
  );
  assert.throws(() => patchOsxSign(target), /reviewed/);
  const config = JSON.parse(
    readFileSync(path.join(root, "package.json"), "utf8"),
  );
  assert.equal(
    config.scripts.postinstall,
    "node scripts/patch-yaml-parser.mjs && node scripts/patch-osx-sign.mjs",
  );
  assert.equal(config.build.afterPack, "scripts/sign-local.mjs");
  const hook = readFileSync(path.join(root, config.build.afterPack), "utf8");
  assert.match(
    hook,
    /patchOsxSign\(undefined, \{ check: true \}\);[\s\S]*?await signAsync\(/,
  );
});
test("real signer walk under low hard FD limit retains all binary targets and bundle postorder", (t) => {
  const target = fixture(t);
  const expected = [];
  for (let i = 0; i < 8; i++) {
    const name = `dir-${i}`,
      dir = path.join(target, name);
    mkdirSync(dir);
    for (let j = 0; j < 80; j++) {
      const filename = String(j).padStart(2, "0");
      const binary = j % 5 === 0;
      writeFileSync(
        path.join(dir, filename),
        binary ? Buffer.from([0, 0, 0, 1]) : "stub\n",
      );
      if (binary) expected.push(path.join(name, filename));
    }
  }
  const inner = "nested.app/inner.framework";
  mkdirSync(path.join(target, inner), { recursive: true });
  writeFileSync(path.join(target, inner, "binary"), Buffer.from([0, 1]));
  writeFileSync(path.join(target, inner, "empty"), "");
  writeFileSync(
    path.join(target, inner, "leftover.cstemp"),
    Buffer.from([0, 1]),
  );
  expected.push(inner + "/binary", inner, "nested.app");
  const entry = path.join(
    path.dirname(createRequire(import.meta.url).resolve("@electron/osx-sign")),
    "util.js",
  );
  const result = spawnSync(
    "/bin/sh",
    [
      "-c",
      'ulimit -Sn 96 && ulimit -Hn 96 && exec "$@"',
      "bounded-sign-test",
      process.execPath,
      "-e",
      `
    const {walkAsync}=require(process.argv[1]);
    const root=process.argv[2];
    walkAsync(root).then(paths=>process.stdout.write(JSON.stringify(paths.map(p=>require("node:path").relative(root,p))))).catch(e=>{console.error(e); process.exitCode=1;});
  `,
      entry,
      target,
    ],
    { encoding: "utf8", timeout: 30000 },
  );
  assert.equal(result.status, 0, String(result.error || result.stderr));
  assert.deepEqual(JSON.parse(result.stdout), expected);
  assert.throws(
    () => readFileSync(path.join(target, inner, "leftover.cstemp")),
    { code: "ENOENT" },
  );
});
