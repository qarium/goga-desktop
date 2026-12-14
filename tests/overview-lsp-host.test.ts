import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  link as hardLink,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { channel } from "node:diagnostics_channel";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { NavigationController } from "../src/host/navigation/controller";

const rpcPath = createRequire(import.meta.url).resolve("vscode-jsonrpc/node");
const server = `
const { createMessageConnection } = require(${JSON.stringify(rpcPath)});
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const rpc = createMessageConnection(process.stdin, process.stdout);
const event = (name, args = {}) => fs.appendFileSync(process.env.TRACE, JSON.stringify({name, pid:process.pid, cwd:process.cwd(), ...args})+'\\n');
event("start");
if (process.env.HELPER) {
  const helper = spawn(process.execPath, ['-e','setInterval(() => {}, 60000)'], {stdio:'ignore'});
  event('helper',{child:helper.pid});
}
const docs = new Map();
rpc.onRequest('initialize', p => {
  event('roots', {folders:p.workspaceFolders, encodings:p.capabilities.general.positionEncodings, dynamicRoots:p.capabilities.workspace?.workspaceFolders === true});
  return {capabilities:{definitionProvider:true, positionEncoding:process.env.ENCODING || 'utf-16', textDocumentSync:2}};
});
rpc.onNotification('textDocument/didOpen', ({textDocument:d}) => { docs.set(d.uri,d.text); event('open',{uri:d.uri,version:d.version}); });
rpc.onNotification('textDocument/didChange', ({textDocument:d,contentChanges:[change]}) => {
  if (!change.range) throw Error('expected an incremental replacement of the old document');
  event('change',{uri:d.uri,range:change.range,version:d.version});
  docs.set(d.uri,change.text);
});
rpc.onNotification('textDocument/didClose', ({textDocument:d}) => { docs.delete(d.uri); event('close',{uri:d.uri}); });
rpc.onRequest('textDocument/definition', async (p, token) => {
  event('definition', {position:p.position});
  token.onCancellationRequested(() => event('cancel'));
  if (process.env.PAUSE_ON_DEFINITION) {
    process.stdin.pause();
    setTimeout(() => { event("watchdog"); process.exit(3); }, 2200);
    return null;
  }
  if (process.env.NEVER_ANSWERS) return new Promise(()=>{});
  if (process.env.CRASH_ONCE && !fs.existsSync(process.env.CRASH_ONCE)) {
    fs.writeFileSync(process.env.CRASH_ONCE,''); process.exit(17);
  }
  const answer = pathToFileURL(path.join(process.cwd(),'module name.py')).href;
  const line = (docs.get(answer) || '').split('\\n').findIndex(line => line.includes('answer'));
  const range = {start:{line,character:3},end:{line,character:9}};
  if (process.env.TARGETS) return JSON.parse(process.env.TARGETS);
  return line < 0 ? null : [{targetUri:answer,targetRange:{start:{line,character:0},end:range.end},targetSelectionRange:range}];
});
rpc.onRequest('shutdown', async () => {
  event('stopping');
  await new Promise(r=>setTimeout(r,Number(process.env.STOP_DELAY || 0)));
  return null;
});
rpc.onNotification('exit',()=>{event('exit');process.exit(0)});
rpc.listen();`;

describe("Overview language server ownership and protocol", () => {
  let tmp: string,
    root: string,
    trace: string,
    script: string,
    controller: NavigationController;
  const doc = (file: string, text: string, version = 1) => ({
    path: file,
    text,
    version,
    languageId: "python",
  });
  const source = doc("main.py", "𐐷.use()");
  const target = doc("module name.py", "# 𐐷\r\n\r\n𐐷 answer(): pass");
  const at = { line: 0, character: 3 };
  const config =
    (cwd = root, extra: Record<string, string> = {}) =>
    async () => ({
      root: cwd,
      language: "python" as const,
      command: process.execPath,
      args: [script],
      env: { ...process.env, TRACE: trace, ...extra },
    });
  const events = async () =>
    (await readFile(trace, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((s) => JSON.parse(s));
  const lookup = (lease = "A", docs = [source, target]) =>
    controller.definition(lease, docs, source.path, at);
  beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(tmpdir(), "desktop-nav-")));
    root = path.join(tmp, "copy A");
    trace = path.join(tmp, "trace");
    script = path.join(tmp, "server.cjs");
    controller = new NavigationController();
    await mkdir(root);
    await Promise.all([
      writeFile(trace, ""),
      writeFile(script, server),
      writeFile(path.join(root, source.path), "saved"),
      writeFile(path.join(root, target.path), "saved"),
    ]);
  });
  afterEach(async () => {
    await controller.dispose();
    await rm(tmp, { recursive: true, force: true });
  });

  it("starts one root, flushes hidden drafts without saving, prefers selection ranges and closes disappeared drafts", async () => {
    expect(await events()).toEqual([]);
    const resolve = vi.fn(config());
    const activation = controller.activate("A", resolve);
    const same = controller.activate("A", resolve);
    const [, , found] = await Promise.all([activation, same, lookup()]);
    expect(found).toEqual({
      kind: "found",
      targets: [
        {
          path: target.path,
          start: { line: 2, character: 3 },
          end: { line: 2, character: 9 },
        },
      ],
    });
    expect(resolve).toHaveBeenCalledTimes(1);
    const changed = { ...target, text: "\n" + target.text, version: 2 };
    expect(await lookup("A", [source, changed])).toMatchObject({
      kind: "found",
      targets: [{ start: { line: 3 } }],
    });
    expect(await lookup("A", [source])).toMatchObject({ kind: "missing" });
    expect(await readFile(path.join(root, target.path), "utf8")).toBe("saved");
    const log = await events();
    expect(log.filter((e) => e.name === "start")).toHaveLength(1);
    expect(log.find((e) => e.name === "roots")).toMatchObject({
      folders: [{ uri: pathToFileURL(root).href }],
      encodings: ["utf-16"],
      dynamicRoots: false,
    });
    expect(log.filter((e) => e.name === "open")).toHaveLength(2);
    expect(log.filter((e) => e.name === "change")).toMatchObject([
      {
        range: {
          start: { line: 0, character: 0 },
          end: { line: 2, character: 17 },
        },
        version: 2,
      },
    ]);
    expect(log.find((e) => e.name === "definition").position).toEqual(at);
    expect(log.filter((e) => e.name === "close")).toMatchObject([
      { uri: pathToFileURL(path.join(root, target.path)).href },
    ]);
  });
  it("traces the exact root sent to initialize, ready and complete retirement without exposing document payloads", async () => {
    const trace = channel("goga.overviewNavigation.root"),
      events: unknown[] = [];
    const record = (e: unknown) => events.push(e);
    trace.subscribe(record);
    try {
      await controller.activate("A", config());
      await lookup();
      await controller.release("A");
      const uri = pathToFileURL(root).href;
      expect(events).toEqual(
        ["initialize", "ready", "retired"].map((event) => ({
          event,
          uri,
          pid: expect.any(Number),
        })),
      );
    } finally {
      trace.unsubscribe(record);
    }
  });
  it("drops non-files, invalid ranges, symlinks, external locations and duplicate targets", async () => {
    const uri = pathToFileURL(path.join(root, source.path)).href;
    const link = path.join(root, "shortcut.py");
    await symlink(path.join(root, source.path), link);
    const alias = path.join(root, "hard-link.py");
    await hardLink(trace, alias);
    const range = { start: at, end: at };
    const targets = [
      { uri: "https://example.invalid/no", range },
      { uri: pathToFileURL(trace).href, range },
      { uri: pathToFileURL(link).href, range },
      { uri: pathToFileURL(alias).href, range },
      { uri: pathToFileURL(root).href, range },
      { uri, range: { start: { line: -1, character: 0 }, end: at } },
      { uri, range },
      { uri, range },
    ];
    await controller.activate(
      "A",
      config(root, { TARGETS: JSON.stringify(targets) }),
    );
    expect(await lookup()).toEqual({
      kind: "found",
      targets: [{ path: source.path, start: at, end: at }],
    });
    expect(
      (await lookup("A", [source, doc("../trace", "not allowed")])).kind,
    ).not.toBe("found");
    expect(
      (await events()).filter((e) => e.name === "definition"),
    ).toHaveLength(1);
  });
  it("distinguishes an external definition from no definition without returning the external path", async () => {
    const range = { start: at, end: at };
    const outside = path.join(tmp, "not-in-the-project", "library.go");
    await controller.activate("A", config(root, {
      TARGETS: JSON.stringify([{ uri: pathToFileURL(outside).href, range }]),
    }));
    expect(await lookup()).toEqual({ kind: "missing", reason: "outside-workspace" });
    await controller.release("A");
    await controller.activate("B", config(root, { TARGETS: "[]" }));
    expect(await lookup("B")).toEqual({ kind: "missing", reason: "no-definition" });
  });
  it("never opens a hidden Kotlin draft or returns a location outside the current Gradle visibility", async () => {
    const uri = pathToFileURL(path.join(root, target.path)).href;
    const restricted = async () => ({
      ...(await config(root, {
        TARGETS: JSON.stringify([{ uri, range: { start: at, end: at } }]),
      })()),
      language: "kotlin" as const,
      documentVisible: (p: string) => p === source.path,
    });
    await controller.activate("K", restricted);
    const result = await controller.definition(
      "K",
      [source, target].map((d) => ({ ...d, languageId: "kotlin" })),
      source.path,
      at,
    );
    expect(result.kind).toBe("missing");
    expect(
      (await events()).filter((e) => e.name === "open").map((e) => e.uri),
    ).toEqual([pathToFileURL(path.join(root, source.path)).href]);
    const hidden = await controller.definition(
      "K",
      [{ ...target, languageId: "kotlin" }],
      target.path,
      at,
    );
    expect(hidden.kind).toBe("unavailable");
    await controller.release("K");
    await expect(
      controller.activate("U", async () => ({
        ...(await config()()),
        language: "kotlin" as const,
      })),
    ).rejects.toThrow();
    expect((await events()).filter((e) => e.name === "start")).toHaveLength(1);
  });
  it("cancels an in-flight lookup, waits for exit before another root and ignores an obsolete release", async () => {
    const next = path.join(tmp, "B");
    await mkdir(next);
    await controller.activate(
      "A",
      config(root, { NEVER_ANSWERS: "1", STOP_DELAY: "90" }),
    );
    const stale = lookup();
    await vi.waitFor(async () =>
      expect((await events()).some((e) => e.name === "definition")).toBe(true),
    );
    const switching = controller.activate("B", config(next));
    await controller.release("A");
    await switching;
    expect(await stale).toMatchObject({ kind: "stale" });
    const log = await events();
    expect(log.some((e) => e.name === "cancel")).toBe(true);
    expect(
      log
        .filter((e) => ["start", "exit", "roots"].includes(e.name))
        .map((e) => [e.name, e.cwd]),
    ).toEqual([
      ["start", root],
      ["roots", root],
      ["exit", root],
      ["start", next],
      ["roots", next],
    ]);
    await controller.release("B");
    expect((await events()).at(-1)?.name).toBe("exit");
  });
  it("retires an unresponsive process even when a hidden draft fills its input pipe", async () => {
    await controller.activate("A", config(root, { PAUSE_ON_DEFINITION: "1" }));
    // Wait for a response that can only be sent after the fake server pauses.
    // Merely observing its didOpen trace can race with a complete jumbo read.
    expect(await lookup("A", [source])).toMatchObject({ kind: "missing" });
    const jumbo = { ...target, text: "x".repeat(1024 * 1024) };
    const writes = vi.spyOn(Socket.prototype, "write");
    try {
      const pending = lookup("A", [source, jumbo]);
      await vi.waitFor(() =>
        expect(
          writes.mock.calls.some(([chunk], index) => {
            const pipe = writes.mock.contexts[index];
            return (
              Buffer.isBuffer(chunk) &&
              chunk.length >= jumbo.text.length &&
              writes.mock.results[index]?.value === false &&
              pipe instanceof Socket &&
              pipe.writableLength > 0
            );
          }),
        ).toBe(true),
      );
      const release = controller.release("A");
      expect(await pending).toMatchObject({ kind: "stale" });
      await release;
    } finally {
      writes.mockRestore();
    }
    expect((await events()).some((e) => e.name === "watchdog")).toBe(false);
    const pid = (await events()).find((e) => e.name === "start").pid;
    expect(() => process.kill(pid, 0)).toThrow();
  }, 4000);
  it("does not start an obsolete resolver in A→B→A and recovers after the active server crashes", async () => {
    let done!: (value: Awaited<ReturnType<ReturnType<typeof config>>>) => void;
    const slow = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<ReturnType<typeof config>>>>((r) => {
          done = r;
        }),
    );
    const old = controller.activate("A", slow).catch(() => {});
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    const other = controller.activate("B", config()).catch(() => {});
    const latest = controller.activate(
      "A",
      config(root, { CRASH_ONCE: path.join(tmp, "crashed") }),
    );
    done(await config()());
    await Promise.all([old, other, latest]);
    expect(await lookup()).toMatchObject({ kind: "unavailable" });
    expect(await lookup()).toMatchObject({ kind: "found" });
    expect((await events()).filter((e) => e.name === "start")).toHaveLength(2);
  });
  it("refuses a server that ignores UTF-16 negotiation and cleans up its private helper", async () => {
    await expect(
      controller.activate(
        "A",
        config(root, { ENCODING: "utf-8", HELPER: "1" }),
      ),
    ).rejects.toThrow();
    await controller.release("A");
    const { child } = (await events()).find((e) => e.name === "helper");
    expect(() => process.kill(child, 0)).toThrow();
  });
});
