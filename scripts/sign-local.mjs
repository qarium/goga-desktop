import {
  copyNavigation,
  navigationProfile,
  verifyNavigationSignatures,
} from "./navigation/package.mjs";
import {
  assertPackageTarget,
  terminalPackageFiles,
  verifyNativeFiles,
} from "./terminal-native-build.mjs";
import path from "node:path";
import {
  copyAssistantModules,
  preserveVendorCode,
  verifyPackagedPlaywright,
} from "./assistant-package.mjs";
import {
  assertLocalKotlinBuild,
  copyLocalKotlin,
} from "./navigation/local-kotlin.mjs";
import { signAsync } from "@electron/osx-sign";
import { patchOsxSign } from "./patch-osx-sign.mjs";

/** Local-only bundle signing: never search or use a user's signing identity. */
export default async function signLocal(context) {
  if (context.electronPlatformName !== "darwin") return;
  patchOsxSign(undefined, { check: true });
  const config = context.packager.config;
  // afterPack runs before builder's fuse/signing steps: prevent a later mutation
  // or a second signing/notarization path from invalidating this local signature.
  if (
    config.electronFuses ||
    config.mac?.identity !== null ||
    config.mac?.notarize !== false
  )
    throw new Error(
      "Local signing requires no fuse mutation, mac.identity=null and mac.notarize=false.",
    );
  const app = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
  );
  const localKotlin = process.env.GOGA_LOCAL_KOTLIN_CANDIDATE === "1";
  if (localKotlin) assertLocalKotlinBuild(context);
  assertPackageTarget(context);
  const binaries = terminalPackageFiles(app);
  await verifyNativeFiles(binaries, process.arch);
  await copyAssistantModules(app, context.packager.projectDir);
  await verifyPackagedPlaywright(app, context.packager.projectDir);
  const navigation = await copyNavigation(
    app,
    context.packager.projectDir,
    process.arch,
    navigationProfile(),
  );
  if (localKotlin) navigation.push(...(await copyLocalKotlin(context, app)));
  await signAsync({
    ignore: (file) => preserveVendorCode(app, file),
    binaries: [...binaries, ...navigation],
    app,
    platform: "darwin",
    identity: "-",
    identityValidation: false,
    preAutoEntitlements: false,
    preEmbedProvisioningProfile: false,
    strictVerify: true,
    // Match the previous local build's non-hardened runtime. This adds a valid
    // sealed identity, not a Developer ID signature or any new OS entitlement.
    optionsForFile: () => ({
      entitlements: [],
      hardenedRuntime: false,
      timestamp: "none",
    }),
  });
  verifyNavigationSignatures(navigation);
}
