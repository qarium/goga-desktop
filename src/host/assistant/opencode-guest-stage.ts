import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { openCodeLocalDocker } from "./opencode-docker-engine";
import type { openOpenCodeGuest } from "./opencode-guest";
import { openCodeGuestPin } from "./opencode-bundle-assets";
import { openCodeSnapshotGuest } from "./opencode-snapshot";
import { openCodeProjectionGuest, openCodeProjectProjection } from "./opencode-projection";
import { openCodeGuestShell } from "./opencode-shell-carrier";
import {
  makeOpenCodeGuestConfig,
  makeOpenCodeGuestEnvironment,
} from "./opencode-guest-config";

type Engine = Pick<
  Awaited<ReturnType<typeof openCodeLocalDocker>>,
  "execProcess"
>;
type Guest = Awaited<ReturnType<typeof openOpenCodeGuest>>;
const py = "/usr/local/bin/python3";
const install =
  "import os,sys; from pathlib import Path; os.umask(0o077); data=sys.stdin.buffer.read(65537);" +
  " assert len(data)<=65536; target=Path(sys.argv[1]);" +
  " mode=int(sys.argv[2], 8); assert mode in (0o400,0o500);" +
  " f=target.open('xb'); f.write(data); f.close(); target.chmod(mode)";
const rejected = () => Error("OpenCode guest asset/staging unavailable");

async function send(
  child: ChildProcessWithoutNullStreams,
  input: Buffer | Readable,
  signal: AbortSignal,
  limitMs = 15_000,
) {
  child.stderr.resume();
  const result = new Promise<string>((resolve, reject) => {
    let output = "";
    const stop = () => {
      child.kill("SIGKILL");
      cleanup();
      reject(rejected());
    };
    const timer = setTimeout(stop, limitMs);
    timer.unref();
    function cleanup() {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
    child.stdout.on("data", (c: Buffer) => {
      output += c.toString("utf8");
      if (output.length > 4096) stop();
    });
    child.once("error", () => {
      cleanup();
      reject(rejected());
    });
    child.once("close", (code) => {
      cleanup();
      if (code === 0) resolve(output);
      else reject(rejected());
    });
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
  try {
    const [output] = await Promise.all([
      result,
      pipeline(
        Buffer.isBuffer(input) ? Readable.from([input]) : input,
        child.stdin,
        { signal },
      ),
    ]);
    return output;
  } catch {
    child.kill("SIGKILL");
    throw rejected();
  }
}

async function file(folder: string, basename: string, max: number, exact = false) {
  const name = path.join(folder, basename);
  if ((await realpath(name)) !== name) throw rejected();
  const fd = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const status = await fd.stat();
    if (
      !status.isFile() ||
      status.nlink !== 1 ||
      status.size <= 0 ||
      status.size > max ||
      (exact && status.size !== max) ||
      status.mode & 0o022
    )
      throw rejected();
    return fd;
  } catch (error) {
    await fd.close();
    throw error;
  }
}

/** Resources are selected by the app's signed build, never by a project or
 * renderer. The guest rehashes the streamed vendor archive before executing. */
export async function stageOpenCodeGuest(
  {
    engine,
    guest,
    resources,
  }: {
    engine: Engine;
    guest: Guest;
    resources: string;
  },
  signal: AbortSignal,
) {
  if (
    !path.isAbsolute(resources) ||
    (await realpath(resources)) !== resources ||
    !/^[a-f0-9]{64}$/.test(guest.id)
  )
    throw rejected();
  const archive = await file(
    resources,
    openCodeGuestPin.archive.name,
    openCodeGuestPin.archive.bytes,
    true,
  );
  const invoke = (args: string[]) =>
    engine.execProcess(["exec", "-i", guest.id, ...args]);
  const installed = new Set<string>();
  async function put(
    name: string,
    bytes: Buffer,
    cancel: AbortSignal,
    mode: "400" | "500" = "400",
  ) {
    if (installed.has(name) || bytes.length > 65536) throw rejected();
    cancel.throwIfAborted();
    await send(
      await invoke([py, "-I", "-c", install, name, mode]),
      bytes,
      cancel,
    );
    installed.add(name);
  }

  async function helper(
    basename: keyof typeof openCodeGuestPin.helpers,
    target: string,
    cancel: AbortSignal,
    mode: "400" | "500" = "400",
  ) {
    const fd = await file(resources, basename, 65536);
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of fd.createReadStream({ autoClose: false, signal: cancel })) {
        size += chunk.length;
        if (size > 65536) throw rejected();
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks, size);
      if (createHash("sha256").update(bytes).digest("hex") !== openCodeGuestPin.helpers[basename])
        throw rejected();
      await put(target, bytes, cancel, mode);
    } finally {
      await fd.close();
    }
  }
  try {
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of archive.createReadStream({
      autoClose: false,
      start: 0,
      signal,
    })) {
      size += chunk.length;
      if (size > openCodeGuestPin.archive.bytes) throw rejected();
      hash.update(chunk);
    }
    if (size !== openCodeGuestPin.archive.bytes ||
        hash.digest("hex") !== openCodeGuestPin.archive.sha256) throw rejected();
    await guest.assertReady();
    await helper("opencode-guest-bootstrap.py", "/lab/bootstrap.py", signal);
    const receipt = JSON.parse(
      await send(
        await invoke([py, "-I", "/lab/bootstrap.py"]),
        archive.createReadStream({
          autoClose: false, start: 0, end: openCodeGuestPin.archive.bytes - 1, signal,
        }),
        signal,
        120_000,
      ),
    );
    if (receipt?.ready !== true || receipt.version !== openCodeGuestPin.version)
      throw rejected();
  } finally {
    await archive.close();
  }
  let configuring = false,
    configured = false,
    responseStarted = false,
    searchEnabled = false,
    launched = false;
  let shellNonce: string | undefined;
  let projectedPath: string | undefined;
  return {
    async project(relative: string, baseText: string, cancel: AbortSignal) {
      if (projectedPath !== undefined || configuring || launched) throw rejected();
      projectedPath = relative;
      const file = openCodeProjectProjection(engine, guest, relative);
      await helper(openCodeProjectionGuest.resource, openCodeProjectionGuest.path, cancel);
      await file.seed(baseText, cancel);
      return file;
    },
    async configure(
      input: {
        model: string;
        nonce: string;
        exaCa?: Buffer;
        shellNonce?: string;
        webFetch?: boolean;
      },
      cancel: AbortSignal,
    ) {
      if (configuring || launched) throw rejected();
      configuring = true;
      await guest.assertReady();
      searchEnabled = input.exaCa !== undefined;
      if (
        input.shellNonce !== undefined &&
        !/^[a-f0-9]{64}$/.test(input.shellNonce)
      )
        throw rejected();
      shellNonce = input.shellNonce;
      const body = makeOpenCodeGuestConfig({
        model: input.model,
        nonce: input.nonce,
        search: searchEnabled,
        webFetch: input.webFetch,
        shell: shellNonce !== undefined,
        ...(projectedPath !== undefined && { projectedPath }),
      });
      await helper(
        "opencode-responses-guest.py",
        "/lab/control/responses.py",
        cancel,
      );
      await helper(
        openCodeSnapshotGuest.resource,
        openCodeSnapshotGuest.path,
        cancel,
      );
      if (shellNonce !== undefined)
        await helper(
          openCodeGuestShell.resource,
          openCodeGuestShell.executable,
          cancel,
          "500",
        );
      if (input.exaCa !== undefined) {
        if (
          !input.exaCa
            .toString("ascii")
            .startsWith("-----BEGIN CERTIFICATE-----\n")
        )
          throw rejected();
        await put("/lab/ca/exa.pem", input.exaCa, cancel);
        await helper("exa-guest-relay.py", "/lab/control/exa.py", cancel);
      }
      await put(
        "/lab/config/opencode/opencode.json",
        Buffer.from(JSON.stringify(body)),
        cancel,
      );
      configured = true;
    },
    async startResponses() {
      if (!configured || responseStarted || launched) throw rejected();
      responseStarted = true;
      await guest.assertReady();
      return invoke([py, "-I", "/lab/control/responses.py", "--guest"]);
    },
    async startExa() {
      if (!configured || !searchEnabled) throw rejected();
      await guest.assertReady();
      return invoke([py, "-I", "/lab/control/exa.py", "exa-v1"]);
    },
    async startShell() {
      if (!configured || !launched || shellNonce === undefined)
        throw rejected();
      await guest.assertReady();
      return invoke([
        py,
        "-I",
        openCodeGuestShell.executable,
        openCodeGuestShell.relayArg,
      ]);
    },
    async startAcp() {
      if (!configured || !responseStarted || launched) throw rejected();
      launched = true;
      await guest.assertReady();
      const env = Object.entries(
        makeOpenCodeGuestEnvironment(searchEnabled, shellNonce),
      ).map(([name, value]) => name + "=" + value);
      return engine.execProcess([
        "exec",
        "-i",
        "-w",
        "/lab/project",
        guest.id,
        "/usr/bin/env",
        "-i",
        ...env,
        "/lab/opencode",
        "acp",
      ]);
    },
  };
}
