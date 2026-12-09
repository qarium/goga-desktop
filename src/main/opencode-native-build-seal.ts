// Unsealed local builds and Intel keep the existing route. The ARM64 release
// compiler replaces this module with the verified digest of its SDK.
export const desktopNativeOpenCodeManifestSHA: string | undefined = undefined;

/** Build-time route choice. No environment override at application startup. */
export const desktopNativeOpenCodeDirect: boolean = false;
