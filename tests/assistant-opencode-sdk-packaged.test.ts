import { expect, it } from "vitest";
import { packagedOpenCodeSDKDigest } from "../src/host/assistant/opencode-sdk-packaged";

it("requires a build-time seal and the packaged Apple Silicon runtime", () => {
  const valid = {packaged:true,platform:"darwin",arch:"arm64",signedManifestSha256:"a".repeat(64)} as const;
  expect(packagedOpenCodeSDKDigest(valid)).toBe(valid.signedManifestSha256);
  for (const changes of [
    {packaged:false},{platform:"linux" as const},{arch:"x64"},
    {signedManifestSha256:undefined},{signedManifestSha256:"available"},
  ]) expect(packagedOpenCodeSDKDigest({...valid,...changes})).toBeUndefined();
});
