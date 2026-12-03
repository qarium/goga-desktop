import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { AssistantWorkingDirectory } from "./domain";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";

const maxCommand = 16_384;
const maxOutput = 2 * 1024 * 1024;
const refused = 125;
const validCommand = (value: string) =>
  typeof value === "string" &&
  !value.includes("\0") &&
  Buffer.byteLength(value) > 0 &&
  Buffer.byteLength(value) <= maxCommand;
const atom = (value: string) => {
  if (
    !path.isAbsolute(value) ||
    path.normalize(value) !== value ||
    /[\x00-\x1f\x7f"\\]/.test(value) ||
    value === "/"
  )
    throw Error("Invalid OpenCode shell boundary");
  return JSON.stringify(value);
};
function packet(type: number, value: Buffer) {
  const header = Buffer.alloc(5);
  header[0] = type;
  header.writeUInt32BE(value.length, 1);
  return Buffer.concat([header, value]);
}
const exit = (code: number) => packet(3, Buffer.from([code]));
const kill = (child?: ChildProcessWithoutNullStreams) => {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    /* already terminated */
  }
};

/** The launcher is invoked in Main, not as a nested macOS sandbox. The shell
 * gets a read-only projection and separate scratch space, never the host's
 * environment, stdin, credentials, or even an address of the inference/web relays. */
const workspaceReadUtilities = [
  "/bin/ls", "/bin/cat", "/usr/bin/find", "/usr/bin/grep", "/usr/bin/head", "/usr/bin/tail", "/usr/bin/wc",
] as const;

export async function spawnReadOnlyOpenCodeShell(
  workdir: AssistantWorkingDirectory,
  scratch: string,
  command: string,
  options?: { workspaceUtilities: true; ripgrep?: string },
): Promise<ChildProcessWithoutNullStreams> {
  if (process.platform !== "darwin" || !validCommand(command))
    throw Error("OpenCode shell is unavailable");
  const root = atom(workdir.path);
  const tmp = atom(scratch);
  if (
    workdir.path === scratch ||
    workdir.path.startsWith(scratch + "/") ||
    scratch.startsWith(workdir.path + "/")
  )
    throw Error("OpenCode shell requires independent scratch");
  const [physical, directory, scratchPhysical, scratchDir] = await Promise.all([
    realpath(workdir.path),
    lstat(workdir.path, { bigint: true }),
    realpath(scratch),
    lstat(scratch, { bigint: true }),
  ]);
  if (
    physical !== workdir.path ||
    !directory.isDirectory() ||
    directory.dev !== workdir.dev ||
    directory.ino !== workdir.ino ||
    scratchPhysical !== scratch ||
    !scratchDir.isDirectory() ||
    scratchDir.uid !== BigInt(process.getuid?.() ?? -1) ||
    (scratchDir.mode & 0o077n) !== 0n
  )
    throw Error("OpenCode shell directory changed");
  // Only the verified runtime lease can supply rg. PATH never includes the
  // project, scratch space, a user directory, or arbitrary host utilities.
  const ripgrep = options?.workspaceUtilities ? options.ripgrep : undefined;
  let ripgrepDirectory: string | undefined;
  if (ripgrep !== undefined) {
    atom(ripgrep);
    ripgrepDirectory = path.dirname(ripgrep);
    if (path.basename(ripgrep) !== "rg" || ripgrepDirectory.includes(path.delimiter) ||
        [workdir.path, scratch].some(dir => ripgrep.startsWith(dir + "/")) ||
        await realpath(ripgrep) !== ripgrep)
      throw Error("Invalid OpenCode ripgrep boundary");
    const rg = await lstat(ripgrep, { bigint: true });
    if (!rg.isFile() || rg.nlink !== 1n || (rg.mode & 0o022n) !== 0n || (rg.mode & 0o111n) === 0n)
      throw Error("Invalid OpenCode ripgrep executable");
  }
  const executables = ["/bin/bash", ...(options?.workspaceUtilities ? workspaceReadUtilities : []), ...(ripgrep ? [ripgrep] : [])]
    .map(file => "(literal " + atom(file) + ")").join(" ");
  const policy = [
    "(version 1)",
    "(deny default)",
    '(import "dyld-support.sb")',
    "(allow process-exec " + executables + ")",
    "(allow process-fork)",
    "(allow signal (target self) (target children))",
    "(allow sysctl-read)",
    '(allow file-read* file-map-executable (subpath "/System/Library") (subpath "/usr/lib") ' + executables + ")",
    "(allow file-read-metadata (path-ancestors " +
      root +
      ") (path-ancestors " +
      tmp +
      ")" + (ripgrep ? " (path-ancestors " + atom(ripgrep) + ")" : "") + ")",
    "(allow file-read* (subpath " +
      root +
      ") (subpath " +
      tmp +
      ') (literal "/dev/null"))',
    "(allow file-write* (subpath " + tmp + ') (literal "/dev/null"))',
    "(deny network*)",
  ].join("\n");
  const child = spawn(
    "/usr/bin/sandbox-exec",
    ["-p", policy, "/bin/bash", "--noprofile", "--norc", "-c", command],
    {
      cwd: workdir.path,
      detached: true,
      env: {
        HOME: scratch,
        TMPDIR: scratch,
        PATH: ripgrepDirectory ? ripgrepDirectory + ":/usr/bin:/bin" : "/usr/bin:/bin",
        LC_ALL: "C",
      },
      stdio: "pipe",
    },
  );
  child.stdin.on("error", () => {});
  child.stdin.end();
  return child;
}

/** A completed, already verified fixed-command result, never a fake child process. */
export interface OpenCodeCompletedShell {
  readonly kind: "completed";
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly exitCode: number;
}
export type OpenCodeShellLaunch =
  ChildProcessWithoutNullStreams | OpenCodeCompletedShell;

/** Private binary stdio bridge for the configured native shell executable.
 * It neither declares a model tool nor supplies an ACP terminal or an MCP.
 * A matching grant is only created by accepting one native tool invocation. */
export async function openCodeShellRelay({
  socketPath,
  launch,
}: {
  socketPath: string;
  launch(
    command: string,
    signal: AbortSignal,
  ): Promise<OpenCodeShellLaunch> | OpenCodeShellLaunch;
}) {
  atom(socketPath);
  if (Buffer.byteLength(socketPath) > 99)
    throw Error("OpenCode shell socket path too long");
  const directory = path.dirname(socketPath);
  const [canonical, info] = await Promise.all([
    realpath(directory),
    lstat(directory),
  ]);
  if (
    canonical !== directory ||
    !info.isDirectory() ||
    (info.mode & 0o077) !== 0 ||
    info.uid !== process.getuid?.()
  )
    throw Error("OpenCode shell socket must be private");

  let grant: { command: string; expires: number } | undefined;
  let closed = false;
  let active = false;
  const sockets = new Set<Socket>();
  const relay = createServer((socket) => {
    if (closed || sockets.size >= 16) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    const request = new AbortController();
    let child: ChildProcessWithoutNullStreams | undefined;
    let authorized = false,
      started = false,
      stopped = false,
      finished = false;
    let input = Buffer.alloc(0),
      output = 0;
    const done = (code: number) => {
      if (finished) return;
      finished = true;
      if (authorized) active = false;
      if (!socket.destroyed) socket.end(exit(code));
    };
    socket.once("close", () => {
      sockets.delete(socket);
      stopped = true;
      request.abort();
      if (!finished) {
        kill(child);
        done(refused);
      }
    });
    socket.on("error", () => socket.destroy());
    socket.setTimeout(3_000, () => socket.destroy());
    socket.on("data", (chunk) => {
      if (started) {
        socket.destroy();
        return;
      }
      if (input.length + chunk.length > maxCommand + 4) {
        done(refused);
        return;
      }
      input = Buffer.concat([input, chunk]);
      if (input.length < 4) return;
      const n = input.readUInt32BE(0);
      if (!n || n > maxCommand || input.length > n + 4) {
        done(refused);
        return;
      }
      if (input.length < n + 4) return;
      started = true;
      socket.setTimeout(0);
      let command: string;
      try {
        command = new TextDecoder("utf-8", { fatal: true }).decode(
          input.subarray(4),
        );
      } catch {
        done(refused);
        return;
      }
      if (
        closed ||
        active ||
        !grant ||
        grant.expires <= performance.now() ||
        !validCommand(command) ||
        grant.command !== command
      ) {
        done(refused);
        return;
      }
      grant = undefined;
      authorized = true;
      active = true;
      void Promise.resolve()
        .then(() => launch(command, request.signal))
        .then(
          (process) => {
            if ("kind" in process) {
              if (stopped || closed) return;
              const { stdout, stderr, exitCode } = process;
              if (
                process.kind !== "completed" ||
                !Buffer.isBuffer(stdout) ||
                !Buffer.isBuffer(stderr) ||
                stdout.length + stderr.length > maxOutput ||
                !Number.isInteger(exitCode) ||
                exitCode < 0 ||
                exitCode > 255
              ) {
                done(refused);
                return;
              }
              if (stdout.length) socket.write(packet(1, stdout));
              if (stderr.length) socket.write(packet(2, stderr));
              done(exitCode);
              return;
            }
            child = process;
            process.once("error", () => {
              kill(process);
              done(refused);
            });
            process.stdin.on("error", () => {});
            if (stopped || closed) {
              kill(process);
              return;
            }
            const forward = (kind: number, chunk: Buffer) => {
              if (finished) return;
              output += chunk.length;
              if (output > maxOutput) {
                kill(process);
                done(refused);
                return;
              }
              if (!socket.write(packet(kind, chunk))) {
                process.stdout.pause();
                process.stderr.pause();
                socket.once("drain", () => {
                  process.stdout.resume();
                  process.stderr.resume();
                });
              }
            };
            process.stdout.on("data", (bytes: Buffer) => forward(1, bytes));
            process.stderr.on("data", (bytes: Buffer) => forward(2, bytes));
            process.once("close", (status) => done(status ?? refused));
          },
          () => done(refused),
        );
    });
  });
  await new Promise<void>((resolve, reject) => {
    relay.once("error", reject);
    relay.listen(socketPath, () => {
      relay.removeListener("error", reject);
      // Server errors after initialization fail closed, without a process crash.
      relay.on("error", () => {
        void close();
      });
      resolve();
    });
  });
  let closing: Promise<void> | undefined;
  function close() {
    if (!closing) {
      closed = true;
      grant = undefined;
      for (const socket of sockets) socket.destroy();
      closing = new Promise<void>((resolve) => relay.close(() => resolve()));
    }
    return closing;
  }
  return {
    path: socketPath,
    allow(command: string) {
      if (
        closed ||
        active ||
        !validCommand(command) ||
        (grant && grant.expires > performance.now())
      )
        throw Error("OpenCode shell approval is unavailable");
      grant = { command, expires: performance.now() + 30_000 };
    },
    close,
  };
}

/** The argv to be launched comes from pinned OpenCode's native request, never
 * a tool title, a user-facing summary or a renderer-provided working path. */
export function prepareOpenCodeShellApproval(
  cwd: string,
  allow: (command: string) => void,
  confirm: (command: string, signal: AbortSignal) => Promise<boolean>,
) {
  atom(cwd);
  return async (request: RequestPermissionRequest, signal: AbortSignal) => {
    const tool = request.toolCall;
    if (
      signal.aborted ||
      tool.kind !== "execute" ||
      tool.rawInput === null ||
      typeof tool.rawInput !== "object" ||
      Array.isArray(tool.rawInput)
    )
      return false;
    const fields = tool.rawInput as Record<string, unknown>;
    const command = fields.command;
    if (
      Object.keys(fields).length !== 2 ||
      fields.workdir !== cwd ||
      typeof command !== "string" ||
      !validCommand(command)
    )
      return false;
    if (!(await confirm(command, signal)) || signal.aborted) return false;
    return { activate: () => allow(command) };
  };
}
