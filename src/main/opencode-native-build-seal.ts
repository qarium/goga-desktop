// Normal builds do not select the native candidate. The release-candidate
// compiler replaces this one module with the hash of its sealed runtime.
export const desktopNativeOpenCodeManifestSHA: string | undefined = undefined;

/** Explicit qualification switch, never enabled by the normal build. */
export const desktopNativeOpenCodeDirect: boolean = false;
