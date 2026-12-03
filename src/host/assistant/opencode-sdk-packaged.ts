/** A release engineer embeds the integrity digest of the exact signed
 * resources. Asset presence, renderer state and environment are not signals
 * to enable an unqualified runtime. */
export function packagedOpenCodeSDKDigest(input: Readonly<{
  packaged: boolean;
  platform: NodeJS.Platform;
  arch: string;
  signedManifestSha256?: string;
}>): string | undefined {
  const hash = input.signedManifestSha256;
  return input.packaged && input.platform === "darwin" && input.arch === "arm64" &&
    typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash) ? hash : undefined;
}
