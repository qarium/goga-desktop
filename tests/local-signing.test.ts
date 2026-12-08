import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
const { signAsync, verifyNativeFiles, copyAssistantModules } = vi.hoisted(
  () => ({
    signAsync: vi.fn<(options: any) => Promise<void>>(async () => {}),
    verifyNativeFiles: vi.fn(async (..._args: any[]) => {}),
    copyAssistantModules: vi.fn(async (_app: string, _project: string) => {}),
  }),
);
vi.mock("@electron/osx-sign", () => ({ signAsync }));
// The packaging contract exercises the real copy and its pinned hashes on disk.
vi.mock("../scripts/assistant-package.mjs", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  copyAssistantModules,
  verifyPackagedPlaywright: vi.fn(async () => {}),
}));
vi.mock("../scripts/terminal-native-build.mjs", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  verifyNativeFiles,
}));
const navigationNative = ["/fixture/navigation/gopls"];
const { copyNavigation, verifyNavigationSignatures } = vi.hoisted(() => ({
  copyNavigation: vi.fn(),
  verifyNavigationSignatures: vi.fn(),
}));
vi.mock("../scripts/navigation/package.mjs", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  copyNavigation,
  verifyNavigationSignatures,
}));
const { copyLocalKotlin } = vi.hoisted(() => ({ copyLocalKotlin: vi.fn() }));
vi.mock("../scripts/navigation/local-kotlin.mjs", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  copyLocalKotlin,
}));
const hookPath = "../scripts/sign-local.mjs";
const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const context = () => ({
  electronPlatformName: "darwin",
  arch: process.arch === "arm64" ? 3 : 1,
  appOutDir: "/fixture/output",
  packager: {
    projectDir: "/fixture/project",
    appInfo: { productFilename: "Goga Desktop" },
    config: { mac: { identity: null, notarize: false } },
  },
});
afterEach(() => vi.unstubAllEnvs());
beforeEach(() => {
  vi.stubEnv("GOGA_BUILD_NAVIGATION", "1");
  vi.stubEnv("GOGA_LOCAL_KOTLIN_CANDIDATE", undefined);
  copyLocalKotlin.mockReset();
  signAsync.mockReset().mockResolvedValue(undefined);
  copyNavigation.mockReset().mockResolvedValue([...navigationNative]);
  verifyNavigationSignatures.mockReset();
  verifyNativeFiles.mockReset().mockResolvedValue(undefined);
  copyAssistantModules.mockReset().mockResolvedValue(undefined);
});
it("requires explicit certificate-free signing in packaged builds", () => {
  expect(pkg.build.afterPack).toBe("scripts/sign-local.mjs");
  expect(pkg.build.mac.identity).toBe(null);
  expect(pkg.build.mac.notarize).toBe(false);
  expect(pkg.devDependencies["@electron/osx-sign"]).toBe("1.3.3");
});
it("signs nested bundle without certificate lookup, profiles, timestamp, or new entitlements", async () => {
  const { default: signLocal } = await import(hookPath);
  await signLocal(context());
  expect(signAsync).toHaveBeenCalledTimes(1);
  const options = signAsync.mock.calls[0][0] as any;
  expect(options).toMatchObject({
    app: "/fixture/output/Goga Desktop.app",
    identity: "-",
    identityValidation: false,
    platform: "darwin",
    preAutoEntitlements: false,
    preEmbedProvisioningProfile: false,
    strictVerify: true,
  });
  expect(options.binaries).toEqual([
    "/fixture/output/Goga Desktop.app/Contents/Resources/terminal/terminal-inspect",
    "/fixture/output/Goga Desktop.app/Contents/Resources/app.asar.unpacked/node_modules/node-pty/build/Release/pty.node",
    "/fixture/output/Goga Desktop.app/Contents/Resources/app.asar.unpacked/node_modules/node-pty/build/Release/spawn-helper",
    ...navigationNative,
  ]);
  expect(verifyNativeFiles).toHaveBeenCalledWith(
    options.binaries.slice(0, 3),
    process.arch,
  );
  expect(copyNavigation).toHaveBeenCalledWith(
    options.app,
    "/fixture/project",
    process.arch,
    "extended",
  );
  expect(verifyNavigationSignatures).toHaveBeenCalledWith(navigationNative);
  expect(copyAssistantModules).toHaveBeenCalledWith(
    options.app,
    "/fixture/project",
  );
  expect(verifyNativeFiles.mock.invocationCallOrder[0]).toBeLessThan(
    copyAssistantModules.mock.invocationCallOrder[0],
  );
  expect(copyAssistantModules.mock.invocationCallOrder[0]).toBeLessThan(
    signAsync.mock.invocationCallOrder[0],
  );
  expect(options.keychain).toBeUndefined();
  expect(options.provisioningProfile).toBeUndefined();
  expect(options.optionsForFile("/fixture/output/Goga Desktop.app")).toEqual({
    entitlements: [],
    hardenedRuntime: false,
    timestamp: "none",
  });
});
it("does not run on other platforms", async () => {
  const { default: signLocal } = await import(hookPath);
  await signLocal({ ...context(), electronPlatformName: "linux" });
  expect(signAsync).not.toHaveBeenCalled();
});
it("aborts packaging rather than accepting a signing failure", async () => {
  const { default: signLocal } = await import(hookPath);
  signAsync.mockRejectedValueOnce(new Error("signature failed"));
  await expect(signLocal(context())).rejects.toThrow("signature failed");
});
it.each(["fuses", "certificate", "notarize"])(
  "rejects conflicting %s configuration before signing",
  async (mode) => {
    const { default: signLocal } = await import(hookPath);
    const c = context() as any;
    if (mode === "fuses")
      c.packager.config.electronFuses = { runAsNode: false };
    if (mode === "certificate") c.packager.config.mac.identity = "certificate";
    if (mode === "notarize") c.packager.config.mac.notarize = true;
    await expect(signLocal(c)).rejects.toThrow();
    expect(signAsync).not.toHaveBeenCalled();
  },
);

it("refuses missing or foreign native binaries before signing", async () => {
  const { default: signLocal } = await import(hookPath);
  verifyNativeFiles.mockRejectedValueOnce(Error("native mismatch"));
  await expect(signLocal(context())).rejects.toThrow("native mismatch");
  expect(signAsync).not.toHaveBeenCalled();
});

it("does not start signing while assistant resources are being prepared", async () => {
  const { default: signLocal } = await import(hookPath);
  let prepared!: () => void;
  let started!: () => void;
  const preparing = new Promise<void>((resolve) => {
    started = resolve;
  });
  copyAssistantModules.mockImplementationOnce(() => {
    started();
    return new Promise<void>((resolve) => {
      prepared = resolve;
    });
  });
  const packaged = signLocal(context());
  await preparing;
  expect(signAsync).not.toHaveBeenCalled();
  prepared();
  await packaged;
  expect(signAsync).toHaveBeenCalledTimes(1);
});

it("refuses to sign when assistant resources fail the integrity check", async () => {
  const { default: signLocal } = await import(hookPath);
  copyAssistantModules.mockRejectedValueOnce(
    Error("adapter integrity mismatch"),
  );
  await expect(signLocal(context())).rejects.toThrow(
    "adapter integrity mismatch",
  );
  expect(signAsync).not.toHaveBeenCalled();
});

it("signs and verifies the standard Python and Go profile without flags", async () => {
  vi.stubEnv("GOGA_BUILD_NAVIGATION", undefined);
  const { default: signLocal } = await import(hookPath);
  await signLocal(context());
  expect(copyNavigation).toHaveBeenCalledWith(
    "/fixture/output/Goga Desktop.app",
    "/fixture/project",
    process.arch,
    "standard",
  );
  expect(verifyNavigationSignatures).toHaveBeenCalledWith(navigationNative);
  expect(signAsync.mock.calls[0][0].binaries).toContain(navigationNative[0]);
  expect(copyLocalKotlin).not.toHaveBeenCalled();
});
it("fails ordinary packaging before signing if the required language servers are absent", async () => {
  vi.stubEnv("GOGA_BUILD_NAVIGATION", undefined);
  copyNavigation.mockRejectedValueOnce(Error("Missing navigation stage"));
  const { default: signLocal } = await import(hookPath);
  await expect(signLocal(context())).rejects.toThrow(
    "Missing navigation stage",
  );
  expect(signAsync).not.toHaveBeenCalled();
});

it("signs and verifies extracted JNI libraries only for the local directory candidate", async () => {
  vi.stubEnv("GOGA_LOCAL_KOTLIN_CANDIDATE", "1");
  vi.stubEnv("CI", undefined);
  vi.stubEnv("GITHUB_ACTIONS", undefined);
  const files = [
    "libjnidispatch.dylib",
    "libsqlitejdbc.dylib",
    "libjansi.dylib",
  ].map((n) => "/fixture/kotlin/native/" + n);
  copyLocalKotlin.mockResolvedValue(files);
  const { default: signLocal } = await import(hookPath);
  await signLocal({ ...context(), targets: [] });
  expect(copyLocalKotlin).toHaveBeenCalledTimes(1);
  expect(signAsync.mock.calls[0][0].binaries).toEqual(
    expect.arrayContaining(files),
  );
  expect(verifyNavigationSignatures).toHaveBeenCalledWith(
    expect.arrayContaining(files),
  );
});
