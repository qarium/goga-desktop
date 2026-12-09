import { packagedOpenCodeSDKDigest } from "../host/assistant/opencode-sdk-packaged";
import { desktopNativeOpenCodeDirect, desktopNativeOpenCodeManifestSHA } from "./opencode-native-build-seal";

/** Identical selection for the application window and the packaged release
 * check. Neither the caller nor an environment variable supplies the seal
 * or the direct flag: both are fixed at build time. */
export function bundledOpenCodeSDK(packaged: boolean, resources: string) {
  const hash = packagedOpenCodeSDKDigest({
    packaged, platform:process.platform, arch:process.arch,
    signedManifestSha256:desktopNativeOpenCodeManifestSHA,
  });
  return hash ? {type:"sdk" as const, resources, manifestSha256:hash,
    ...(desktopNativeOpenCodeDirect && {direct:true as const})} : undefined;
}
