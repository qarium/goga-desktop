import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { WebSocketServer } from "ws";
import { tmpdir } from "node:os";
import path from "node:path";
import { verifyPackagedPlaywright } from "../assistant-package.mjs";

const readRoot = async (name) => JSON.parse(await readFile(new URL(`../../${name}`, import.meta.url), "utf8"));
const version = "1.62.1";

test("assistant ships the exact official Playwright Core SDK as a runtime dependency", async () => {
  const [pkg, lock] = await Promise.all([readRoot("package.json"), readRoot("package-lock.json")]);
  const locked = lock.packages["node_modules/playwright-core"];
  assert.equal(pkg.dependencies["playwright-core"], version);
  assert.equal(lock.packages[""].dependencies["playwright-core"], version);
  assert.equal(locked.version, version);
  assert.notEqual(locked.dev, true);
  assert.equal(locked.resolved, `https://registry.npmjs.org/playwright-core/-/playwright-core-${version}.tgz`);
  assert.equal(locked.integrity, "sha512-wPYSwEBJY9GHraISXqyqtx0na0LpO3XEX7jNDhntbex7tzUS7kLnZsOlFruFJB4Hi/rhDMjXGqHewDZ68nYZVw==");
  assert.equal(locked.hasInstallScript, undefined);
  assert.equal(locked.dependencies, undefined);
});

test("the signed app stages the SDK once, outside ASAR, without browser binaries", async () => {
  const { build } = await readRoot("package.json");
  assert.ok(build.files.includes("!node_modules/playwright-core/**"));
  const resource = build.extraResources.filter(({ to }) => to === "assistant-runtimes/playwright-core");
  assert.deepEqual(resource, [{
    from: "node_modules/playwright-core",
    to: "assistant-runtimes/playwright-core",
    filter: ["package.json", "LICENSE", "NOTICE", "ThirdPartyNotices.txt", "index.js", "index.mjs", "browsers.json", "lib/**"],
  }]);
});


test("packaging refuses to sign a bundle with missing CDP resources, wrong version, or an alias", async () => {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "goga-test-playwright-package-"));
  try {
    const app = path.join(root,"Fixture.app");
    const target = path.join(app,"Contents","Resources","assistant-runtimes","playwright-core");
    const lock = await readRoot("package-lock.json");
    await writeFile(path.join(root,"package-lock.json"),JSON.stringify(lock));
    await assert.rejects(() => verifyPackagedPlaywright(app,root), /Playwright/);
    await mkdir(path.join(target,"lib"),{recursive:true});
    const metadata = (v) => JSON.stringify({name:"playwright-core",version:v});
    await writeFile(path.join(target,"package.json"),metadata("0.0.0"));
    await writeFile(path.join(target,"index.js"),"fixture");
    await writeFile(path.join(target,"lib","utilsBundle.js"),"fixture");
    await writeFile(path.join(target,"lib","coreBundle.js"),"fixture");
    await assert.rejects(() => verifyPackagedPlaywright(app,root), /Playwright/);
    await writeFile(path.join(target,"package.json"),metadata(version));
    await assert.doesNotReject(() => verifyPackagedPlaywright(app,root));
    await rm(path.join(target,"lib","utilsBundle.js"));
    await symlink(path.join(target,"index.js"),path.join(target,"lib","utilsBundle.js"));
    await assert.rejects(() => verifyPackagedPlaywright(app,root), /Playwright/);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test("Claude CDP delivers batched frames in separate turns, before the socket close", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "goga-test-cdp-frames-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = path.join(root, "index.cjs");
  const connector = path.join(root, "connector.cjs");
  await mkdir(path.join(root, "lib"));
  const sdkDir = path.dirname(createRequire(import.meta.url).resolve("playwright-core/package.json"));
  await symlink(path.join(sdkDir, "lib/utilsBundle.js"), path.join(root, "lib/utilsBundle.js"));
  // Like Playwright: install the main-world listener in the continuation of
  // getFrameTree. The executionContextCreated event may share its TCP packet.
  await writeFile(entry, `
    exports.chromium = { connectOverCDP(transport) {
      return new Promise(resolve => {
        const seen = [];
        let listening = false;
        transport.onmessage = event => {
          if (event === "tree") {
            seen.push("tree");
            Promise.resolve().then(() => { listening = true; seen.push("ready"); });
          } else seen.push(listening ? event : "lost");
        };
        transport.onclose = () => resolve([...seen, "close"]);
        transport.send("start");
      });
    } };
  `);
  await build({ entryPoints: [fileURLToPath(new URL("../../src/native/claude-stock-demo.ts", import.meta.url))],
    outfile: connector, bundle: true, format: "cjs", platform: "node" });
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
  await once(server, "listening");
  t.after(() => {
    for (const socket of server.clients) socket.terminate();
    return new Promise(resolve => server.close(resolve));
  });
  server.on("connection", ws => ws.once("message", () => {
    // One TCP write of three valid text frames plus the close frame.
    ws._socket.cork();
    for (const event of ["tree", "main-world", "last"]) ws.send(JSON.stringify(event));
    ws.close(1000);
    ws._socket.uncork();
  }));
  const { stdout } = await promisify(execFile)(process.execPath, ["-e",
    "require(process.argv[1]).connectClaudeDemo().then(x=>console.log(JSON.stringify(x))).catch(e=>{console.error(e);process.exitCode=1})",
    connector], { timeout: 10000, env: { ...process.env, GD_PLAYWRIGHT_CORE: entry, GD_DEMO_TRANSPORT: "direct",
      GD_DEMO_CDP: `ws://127.0.0.1:${server.address().port}/devtools/browser/${"1".repeat(48)}` } });
  assert.deepEqual(JSON.parse(stdout), ["tree", "ready", "main-world", "last", "close"]);
});
