/** Product runtime boundary for stock Linux ARM64 OpenCode. The isolated
 * listener is guest-only, because a stock ACP client allocates an internal
 * port that cannot be fixed on macOS. No Docker args come from the model. */
import { openCodeGuestPin } from "./opencode-bundle-assets";

export const openCodeGuestImage = openCodeGuestPin.image;
export const openCodeGuestLinuxDigest = openCodeGuestPin.archive.sha256;
export const openCodeGuestUser = "65532:65532";
const bytes = 1024 ** 3;
const maxProcesses = 128;
const tmpfs = [
  "rw",
  "exec",
  "nosuid",
  "nodev",
  "mode=0700",
  "size=680m",
  "uid=65532",
  "gid=65532",
];
const validContainerId = (id: string) => /^[a-f0-9]{64}$/.test(id);
const validMarker = (id: string) => /^[a-f0-9]{32}$/.test(id);
const startup =
  "import os,sys; os.umask(0o077); print('READY',flush=True); sys.stdin.buffer.read(1)";

export function makeOpenCodeGuestRecipe(marker: string) {
  if (!validMarker(marker)) throw Error("Invalid OpenCode guest identity");
  const name = "goga-opencode-" + marker;
  function withId(id: string, args: string[]) {
    if (!validContainerId(id)) throw Error("Invalid OpenCode guest identity");
    return [...args, id];
  }
  return {
    name,
    create: [
      "create",
      "--rm",
      "--interactive",
      "--init",
      "--pull=never",
      "--name=" + name,
      "--label=io.goga.opencode=" + marker,
      "--platform=" + openCodeGuestPin.platform,
      "--network=none",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges:true",
      `--pids-limit=${maxProcesses}`,
      `--memory=${bytes}`,
      "--user=" + openCodeGuestUser,
      "--tmpfs=/lab:" + tmpfs.join(","),
      "--entrypoint=/usr/local/bin/python3",
      openCodeGuestImage,
      "-c",
      startup,
    ],
    lease: (id: string) => withId(id, ["start", "--attach", "--interactive"]),
    inspect: (id: string) => withId(id, ["inspect", "--type=container"]),
    // Installations may have other Docker workloads. This uses only the
    // unpredictable name generated for this specific owned create request.
    cleanup: ["rm", "-f", name],
  };
}

type Obj = Readonly<Record<string, unknown>>;
const get = (value: unknown): Obj =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Obj)
    : {};
const exactList = (actual: unknown, expected: readonly string[]) =>
  Array.isArray(actual) &&
  actual.length === expected.length &&
  expected.every((e) => actual.includes(e));
const empty = (value: unknown) =>
  value == null ||
  (Array.isArray(value) && value.length === 0) ||
  (typeof value === "object" && Object.keys(value).length === 0);
const fieldsEmpty = (value: Obj, names: string[]) =>
  names.every((key) => empty(value[key]));

export function validateOpenCodeGuest(
  inspection: unknown,
  id: string,
  marker: string,
): boolean {
  if (!validContainerId(id) || !validMarker(marker)) return false;
  const meta = get(inspection);
  const cfg = get(meta.Config);
  const host = get(meta.HostConfig);
  const net = get(meta.NetworkSettings);
  const tf = get(host.Tmpfs);
  return (
    meta.Id === id &&
    meta.Name === "/goga-opencode-" + marker &&
    meta.Image === openCodeGuestImage &&
    get(cfg.Labels)["io.goga.opencode"] === marker &&
    cfg.User === openCodeGuestUser &&
    cfg.OpenStdin === true &&
    cfg.Tty === false &&
    get(meta.State).Running === true &&
    host.NetworkMode === "none" &&
    host.ReadonlyRootfs === true &&
    host.Privileged === false &&
    host.AutoRemove === true &&
    host.Init === true &&
    host.Memory === bytes &&
    host.PidsLimit === maxProcesses &&
    exactList(host.CapDrop, ["ALL"]) &&
    exactList(host.SecurityOpt, ["no-new-privileges:true"]) &&
    host.PidMode !== "host" &&
    host.IpcMode !== "host" &&
    host.UTSMode !== "host" &&
    fieldsEmpty(host, [
      "Binds",
      "Mounts",
      "PortBindings",
      "Links",
      "Devices",
      "DeviceRequests",
      "CapAdd",
      "VolumesFrom",
      "ExtraHosts",
    ]) &&
    host.PublishAllPorts !== true &&
    Array.isArray(meta.Mounts) &&
    meta.Mounts.length === 0 &&
    Object.keys(tf).length === 1 &&
    typeof tf["/lab"] === "string" &&
    exactList(tf["/lab"].split(","), tmpfs) &&
    exactList(Object.keys(get(net.Networks)), ["none"]) &&
    empty(net.Ports)
  );
}

/** Only a trusted local-engine launcher may implement this. The attachment
 * owns stdin until close; READY proves that the guest PID1 holds the lease. */
export interface OpenCodeLocalEngine {
  call(args: readonly string[], signal?: AbortSignal): Promise<string>;
  attach(
    args: readonly string[],
    signal: AbortSignal,
  ): Promise<{ close(): Promise<void> }>;
}

export async function openOpenCodeGuest(
  engine: OpenCodeLocalEngine,
  signal: AbortSignal,
  marker: string,
) {
  const recipe = makeOpenCodeGuestRecipe(marker);
  signal.throwIfAborted();
  let lease: Awaited<ReturnType<OpenCodeLocalEngine["attach"]>> | undefined;
  let closed: Promise<void> | undefined;
  let created = false;
  const onAbort = () => void close().catch(() => {});
  function close() {
    if (!closed) {
      signal.removeEventListener("abort", onAbort);
      closed = (async () => {
        try {
          await lease?.close();
        } finally {
          if (created) await engine.call(recipe.cleanup);
        }
      })();
    }
    return closed;
  }

  try {
    // create may finish immediately ahead of cancellation. Do not abort the
    // create response; the random name is the scope of its cleanup.
    created = true;
    const id = (await engine.call(recipe.create)).trim();
    if (!validContainerId(id)) throw Error("Invalid OpenCode guest identity");
    signal.throwIfAborted();
    lease = await engine.attach(recipe.lease(id), signal);
    async function assertReady() {
      signal.throwIfAborted();
      if (closed) throw Error("OpenCode guest closed");
      const raw = await engine.call(recipe.inspect(id), signal);
      const result: unknown = raw.length <= 128 * 1024 ? JSON.parse(raw) : null;
      if (
        !Array.isArray(result) ||
        result.length !== 1 ||
        !validateOpenCodeGuest(result[0], id, marker)
      )
        throw Error("OpenCode guest isolation unavailable");
      signal.throwIfAborted();
      if (closed) throw Error("OpenCode guest closed");
    }
    signal.addEventListener("abort", onAbort, { once: true });
    await assertReady();
    return Object.freeze({ id, assertReady, close });
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
