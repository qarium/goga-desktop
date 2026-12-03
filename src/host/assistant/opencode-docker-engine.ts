import {
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import path from "node:path";
import type { OpenCodeLocalEngine } from "./opencode-guest";

const docker = "/Applications/Docker.app/Contents/Resources/bin/docker";
const unavailable = () => Error("Local isolated OpenCode engine unavailable");

function terminateAttached(
  child: ChildProcessWithoutNullStreams,
): Promise<void> {
  child.stdin.end();
  if (child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      // This is the Docker CLI client we launched, not a Docker engine or
      // another user's container. The host controller additionally removes
      // its own container name if the guest stdin lease did not end it.
      child.kill("SIGKILL");
      resolve();
    }, 1700);
    timer.unref();
    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Accept only a canonical locally owned Docker Desktop socket and run
 * the installed Desktop binary. No inherited shell environment, context,
 * credentials, image downloads, or automatic Docker installation. */
export async function openCodeLocalDocker(socket: string) {
  if (
    process.platform !== "darwin" ||
    process.arch !== "arm64" ||
    !path.isAbsolute(socket) ||
    path.normalize(socket) !== socket ||
    !socket.endsWith("/.docker/run/docker.sock") ||
    /[\x00-\x1f\x7f?#]/.test(socket)
  )
    throw unavailable();
  const [physical, initial, executable] = await Promise.all([
    realpath(socket),
    lstat(socket, { bigint: true }),
    lstat(docker),
  ]).catch(() => {
    throw unavailable();
  });
  if (
    physical !== socket ||
    !initial.isSocket() ||
    initial.uid !== BigInt(process.getuid?.() ?? -1) ||
    !executable.isFile() ||
    !(executable.mode & 0o111) ||
    executable.mode & 0o022
  )
    throw unavailable();
  const config = await mkdtemp("/private/tmp/goga-oc-engine-");
  const prefix = ["--config=" + config, "--host=unix://" + socket];
  const env = { HOME: config, PATH: "/usr/bin:/bin", LC_ALL: "C" };
  let disposed = false;

  async function valid() {
    if (disposed) throw unavailable();
    const status = await lstat(socket, { bigint: true }).catch(() => {
      throw unavailable();
    });
    if (
      !status.isSocket() ||
      status.dev !== initial.dev ||
      status.ino !== initial.ino ||
      (await realpath(socket)) !== socket
    )
      throw unavailable();
  }

  async function execProcess(args: readonly string[]) {
    await valid();
    const child = spawn(docker, [...prefix, ...args], {
      cwd: config,
      env,
      stdio: "pipe",
      detached: true,
    });
    // Consumers register their own lifecycle handling. Never print the
    // engine's errors or stderr from guest-configured commands.
    child.on("error", () => {});
    child.stdin.on("error", () => {});

    return child;
  }

  const engine: OpenCodeLocalEngine & {
    execProcess: typeof execProcess;
    dispose(): Promise<void>;
  } = {
    async call(args, signal) {
      await valid();
      signal?.throwIfAborted();
      return new Promise((resolve, reject) => {
        execFile(
          docker,
          [...prefix, ...args],
          {
            cwd: config,
            env,
            signal,
            timeout: 15000,
            maxBuffer: 128 * 1024,
            encoding: "utf8",
          },
          (error, stdout, stderr) => {
            if (!error) {
              resolve(stdout);
              return;
            }
            if (
              args[0] === "rm" &&
              args.length === 3 &&
              args[1] === "-f" &&
              /^goga-opencode-[a-f0-9]{32}$/.test(args[2]) &&
              stderr.trim() ===
                "Error response from daemon: No such container: " + args[2]
            ) {
              resolve("");
              return;
            }
            reject(unavailable());
          },
        );
      });
    },
    async attach(args, signal) {
      signal.throwIfAborted();
      const child = await execProcess(args);
      child.stderr.resume();
      let closed: Promise<void> | undefined;
      const close = () => (closed ??= terminateAttached(child));
      try {
        await new Promise<void>((resolve, reject) => {
          let prefix = Buffer.alloc(0);
          const timer = setTimeout(fail, 12000);
          timer.unref();
          function cleanup() {
            clearTimeout(timer);
            signal.removeEventListener("abort", fail);
            child.removeListener("close", fail);
            child.removeListener("error", fail);
            child.stdout.removeListener("data", receive);
          }
          function fail() {
            cleanup();
            reject(unavailable());
          }
          function receive(bytes: Buffer) {
            if (prefix.length + bytes.length > 6) {
              fail();
              return;
            }
            prefix = Buffer.concat([prefix, bytes]);
            if (prefix.length !== 6) return;
            if (!prefix.equals(Buffer.from("READY\n"))) {
              fail();
              return;
            }
            cleanup();
            child.stdout.resume();
            resolve();
          }
          signal.addEventListener("abort", fail, { once: true });
          child.once("close", fail);
          child.once("error", fail);
          child.stdout.on("data", receive);
          if (signal.aborted) fail();
        });
        return { close };
      } catch (error) {
        await close();
        throw error;
      }
    },
    execProcess,
    async dispose() {
      if (disposed) return;
      disposed = true;
      await rm(config, { recursive: true, force: true });
    },
  };
  return engine;
}
