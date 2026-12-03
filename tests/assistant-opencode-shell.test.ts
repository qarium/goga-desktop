import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  lstat,
  mkdtemp,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createConnection, createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { expect, it } from "vitest";
import {
  openCodeShellRelay,
  spawnReadOnlyOpenCodeShell,
} from "../src/host/assistant/opencode-shell";

const darwinFixture =
  process.platform === "darwin" &&
  process.env.GOGA_OPENCODE_NATIVE_SHELL === "1";
const temporary = () => mkdtemp("/private/tmp/goga-ocs-");

async function request(socketPath: string, command: string) {
  const s = createConnection(socketPath);
  const bytes = Buffer.from(command, "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length);
  s.write(Buffer.concat([header, bytes]));
  const frames = [];
  for await (const data of s) frames.push(data);
  const response = Buffer.concat(frames);
  const output = { stdout: "", stderr: "", exit: -1 };
  let i = 0;
  while (i + 5 <= response.length) {
    const kind = response[i];
    const size = response.readUInt32BE(i + 1);
    i += 5;
    const data = response.subarray(i, i + size);
    i += size;
    if (kind === 1) output.stdout += data.toString();
    else if (kind === 2) output.stderr += data.toString();
    else if (kind === 3 && size === 1) output.exit = data[0];
    else throw Error("bad shell frame");
  }
  expect(i).toBe(response.length);
  return output;
}

it.skipIf(!darwinFixture)(
  "runs the separate offline Bash process only for the exact approved single use",
  async () => {
    const root = await realpath(await temporary());
    const workdir = path.join(root, "workspace");
    const scratch = path.join(root, "scratch");
    await mkdir(workdir, { mode: 0o700 });
    await mkdir(scratch, { mode: 0o700 });
    const id = await lstat(workdir, { bigint: true });
    const fake = createServer();
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
    const port = (fake.address() as AddressInfo).port;
    await writeFile(
      path.join(workdir, "verify.sh"),
      "printf 'topic-ok'; exit 1\n",
    );
    await writeFile(path.join(root, "sibling"), "do-not-read\n");
    await symlink(path.join(root, "sibling"), path.join(workdir, "link"));
    // The shell relays real stdio and status; the no-network case targets an
    // actual listening socket, not a URL that merely refuses connections.
    const command = [
      "if ( : < ./link ); then exit 7; fi",
      "if ( printf x > ./blocked ); then exit 8; fi",
      `if ( : > /dev/tcp/127.0.0.1/${port} ); then exit 9; fi`,
      'test -z "${GOGA_OPEN_CODE_AUTH_CANARY:-}" || exit 10',
      "source ./verify.sh",
    ]
      .join("\n")
      .replaceAll(
        "GOGA_OPEN_CODE_AUTH_CANARY",
        "GOGA_OPEN_CODE_SHELL_TEST_CANARY",
      );
    const envName = "GOGA_OPEN_CODE_SHELL_TEST_CANARY";
    const previous = process.env[envName];
    process.env[envName] = "isolated";
    let relay: Awaited<ReturnType<typeof openCodeShellRelay>> | undefined;
    try {
      relay = await openCodeShellRelay({
        socketPath: path.join(root, "s"),
        launch: (call) =>
          spawnReadOnlyOpenCodeShell(
            { path: workdir, dev: id.dev, ino: id.ino },
            scratch,
            call,
          ),
      });
      const bridge = path.join(root, "bash");
      execFileSync("/usr/bin/clang", [
        "-Wall",
        "-Wextra",
        "-Werror",
        path.resolve("src/native/opencode-shell-client.c"),
        "-o",
        bridge,
      ]);
      function startNative(cwd: string, text: string) {
        // Use async pipes so our local socket server remains able to stream.
        return new Promise<{ code: number | null; out: string; err: string }>(
          (resolve, reject) => {
            let out = "",
              err = "";
            const proc = spawn(bridge, ["-c", text], {
              cwd,
              env: {
                GOGA_OPENCODE_SHELL_SOCKET: relay!.path,
                GOGA_OPENCODE_SHELL_CWD: workdir,
              },
            });
            proc.stdout.on("data", (data) => (out += data.toString()));
            proc.stderr.on("data", (data) => (err += data.toString()));
            proc.once("error", reject);
            proc.once("close", (code) => resolve({ code, out, err }));
          },
        );
      }
      expect((await request(relay.path, command)).exit).toBe(125);
      relay.allow(command);
      expect((await request(relay.path, command + "\n# differs")).exit).toBe(
        125,
      );
      expect((await startNative(scratch, command)).code).toBe(125);
      const result = await startNative(workdir, command);
      expect(result.code).toBe(1);
      expect(result.out).toBe("topic-ok");
      expect(result.err).toContain("Operation not permitted");
      expect((await startNative(workdir, command)).code).toBe(125);
      await expect(lstat(path.join(workdir, "blocked"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      if (previous === undefined) delete process.env[envName];
      else process.env[envName] = previous;
      await relay?.close();
      await new Promise<void>((r) => fake.close(() => r()));
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("rejected shell relays can never open an arbitrary or relative socket", async () => {
  await expect(
    openCodeShellRelay({
      socketPath: "../../s",
      launch: () => spawn("/usr/bin/false", [], { stdio: "pipe" }),
    }),
  ).rejects.toThrow();
});

it.skipIf(!darwinFixture)("finds bundled rg without admitting other binaries or files", async () => {
  const root = await realpath(await temporary());
  const workdir = path.join(root, "workspace");
  const scratch = path.join(root, "scratch");
  const bin = path.join(root, "sealed bin");
  const ripgrep = path.join(bin, "rg");
  const neighbor = path.join(root, "neighbor.txt");
  try {
    for (const dir of [workdir, scratch, bin]) await mkdir(dir, { mode: 0o700 });
    await writeFile(path.join(workdir, "fixture.txt"), "fixture-match\n");
    await writeFile(neighbor, "out-of-scope\n");
    const executable = '#!/bin/bash\nIFS= read -r line < "$1" || exit 2\nprintf "%s\\n" "$line"\n';
    await writeFile(ripgrep, executable, { mode: 0o500 });
    await writeFile(path.join(bin, "other"), executable, { mode: 0o500 });
    const { ino, dev } = await lstat(workdir, { bigint: true });
    const command = [
      "rg ./fixture.txt || exit 20",
      'if other ./fixture.txt; then exit 21; fi',
      'if rg ' + JSON.stringify(neighbor) + '; then exit 22; fi',
      'if printf x >> "$(command -v rg)"; then exit 23; fi',
    ].join("\n");
    const child = await spawnReadOnlyOpenCodeShell({ path: workdir, ino, dev }, scratch, command,
      { workspaceUtilities: true, ripgrep });
    let stdout = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.resume();
    expect(await once(child, "close")).toEqual([0, null]);
    expect(stdout).toBe("fixture-match\n");
  } finally { await rm(root, { recursive: true, force: true }); }
});
