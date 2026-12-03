import { openCodeLocalDocker } from "../src/host/assistant/opencode-docker-engine";
import { expect, test, vi } from "vitest";
import {
  openCodeGuestImage,
  openCodeGuestLinuxDigest,
  makeOpenCodeGuestRecipe,
  openOpenCodeGuest,
  validateOpenCodeGuest,
} from "../src/host/assistant/opencode-guest";

const id = "a".repeat(64);
const entropy = "b".repeat(32);
function specimen() {
  return {
    Id: id,
    Name: "/goga-opencode-" + entropy,
    Image: openCodeGuestImage,
    Config: {
      User: "65532:65532",
      Labels: { "io.goga.opencode": entropy },
      Tty: false,
      OpenStdin: true,
    },
    HostConfig: {
      NetworkMode: "none",
      ReadonlyRootfs: true,
      Privileged: false,
      AutoRemove: true,
      Init: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      Tmpfs: {
        "/lab": "rw,exec,nosuid,nodev,size=680m,mode=0700,uid=65532,gid=65532",
      },
      Memory: 1073741824,
      PidsLimit: 128,
    },
    Mounts: [],
    NetworkSettings: { Networks: { none: {} }, Ports: {} },
    State: { Running: true },
  };
}

test("native guest recipe is local, credential-free, pinned and leased through stdin", () => {
  const recipe = makeOpenCodeGuestRecipe(entropy);
  const args = recipe.create;
  expect(recipe.name).toBe("goga-opencode-" + entropy);
  expect(args.slice(0, 3)).toEqual(["create", "--rm", "--interactive"]);
  expect(args).toContain("--pull=never");
  expect(args).toContain("--network=none");
  expect(args).toContain("--read-only");
  expect(args).toContain("--cap-drop=ALL");
  expect(args).not.toContain("--mount");
  expect(args).not.toContain("--volume");
  expect(args.join(" ")).not.toContain("docker.sock");
  expect(args).toContain(openCodeGuestImage);
  expect(openCodeGuestLinuxDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(recipe.lease(id)).toEqual(["start", "--attach", "--interactive", id]);
  expect(recipe.inspect(id)).toEqual(["inspect", "--type=container", id]);
  expect(recipe.cleanup).toEqual(["rm", "-f", recipe.name]);
  expect(() => recipe.lease("--help")).toThrow();
  expect(() => makeOpenCodeGuestRecipe("../existing")).toThrow();
});

test("only the exact inspected guest may receive data", () => {
  expect(validateOpenCodeGuest(specimen(), id, entropy)).toBe(true);
  const unexpected = [
    (x: any) => (x.Name = "/some-other-container"),
    (x: any) => (x.HostConfig.NetworkMode = "host"),
    (x: any) => (x.HostConfig.Binds = ["/abc:/abc"]),
    (x: any) => (x.HostConfig.PortBindings = { "443/tcp": [{}] }),
    (x: any) => (x.HostConfig.Privileged = true),
    (x: any) => (x.HostConfig.PidMode = "host"),
    (x: any) => (x.HostConfig.IpcMode = "host"),
    (x: any) => (x.HostConfig.SecurityOpt = []),
    (x: any) => (x.HostConfig.CapAdd = ["NET_ADMIN"]),
    (x: any) => (x.HostConfig.Devices = ["/dev/sda"]),
    (x: any) => (x.HostConfig.Tmpfs["/other"] = "rw"),
    (x: any) => (x.HostConfig.Tmpfs["/lab"] = "rw"),
    (x: any) => x.Mounts.push({ Type: "bind", Destination: "/lab" }),
    (x: any) => (x.NetworkSettings.Networks.bridge = {}),
    (x: any) => (x.NetworkSettings.Ports["123/tcp"] = [{ HostPort: "12345" }]),
    (x: any) => (x.Config.User = "0"),
    (x: any) => (x.State.Running = false),
  ];
  for (const mutate of unexpected) {
    const view = specimen();
    mutate(view);
    expect(validateOpenCodeGuest(view, id, entropy)).toBe(false);
  }
  expect(validateOpenCodeGuest(null, id, entropy)).toBe(false);
});

test("host checks isolated guest after attach and revokes it once even on cancellation", async () => {
  const recipe = makeOpenCodeGuestRecipe(entropy);
  const controller = new AbortController();
  const close = vi.fn(async () => {});
  const call = vi.fn(async (args: readonly string[]) => {
    if (args[0] === "create") return id + "\n";
    if (args[0] === "inspect") return JSON.stringify([specimen()]);
    if (args[0] === "rm") return recipe.name + "\n";
    throw Error("unexpected engine command");
  });
  const attached = vi.fn(async () => ({ close }));
  const g = await openOpenCodeGuest(
    { call, attach: attached },
    controller.signal,
    entropy,
  );
  expect(g.id).toBe(id);
  expect(call.mock.calls.map(([a]) => a)).toEqual([
    recipe.create,
    recipe.inspect(id),
  ]);
  expect(attached).toHaveBeenCalledExactlyOnceWith(
    recipe.lease(id),
    controller.signal,
  );
  controller.abort();
  await expect(g.assertReady()).rejects.toThrow();
  await g.close();
  await g.close();
  expect(close).toHaveBeenCalledOnce();
  expect(call.mock.calls.map(([a]) => a).filter((a) => a[0] === "rm")).toEqual([
    recipe.cleanup,
  ]);
});

test("a forged or less isolated guest fails before a handle is returned and never targets another guest", async () => {
  const view = specimen();
  view.HostConfig.NetworkMode = "bridge";
  const controller = new AbortController();
  const close = vi.fn(async () => {});
  const call = vi.fn(async (args: readonly string[]) =>
    args[0] === "create"
      ? id
      : args[0] === "inspect"
        ? JSON.stringify([view])
        : "",
  );
  await expect(
    openOpenCodeGuest(
      { call, attach: async () => ({ close }) },
      controller.signal,
      entropy,
    ),
  ).rejects.toThrow();
  expect(close).toHaveBeenCalledOnce();
  expect(call.mock.calls.at(-1)?.[0]).toEqual(
    makeOpenCodeGuestRecipe(entropy).cleanup,
  );
});

test("local Docker selection fails closed before invoking a CLI for missing or remote endpoints", async () => {
  await expect(openCodeLocalDocker("ssh://example.invalid")).rejects.toThrow();
  await expect(openCodeLocalDocker("/var/tmp/absent-goga-opencode/docker.sock")).rejects.toThrow();
  await expect(openCodeLocalDocker("/private/tmp/../tmp/docker.sock")).rejects.toThrow();
});
