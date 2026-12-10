/** This internal environment variable is consumed by the trusted prefix, not
 * sent as model context or propagated into the actual project command. */
export const claudeStockShellEnvironment = "GOGA_CLAUDE_STOCK_SHELL";
export type ClaudeStockShellConfiguration = {
  workdir: { path:string; dev:string; ino:string };
  env: Record<string,string>;
  values: string[];
  reviewed?: {guard:string};
};

/** Vendor-generated sandbox proxy. Authentication may be in URI userinfo;
 * reject all other destinations rather than quietly connecting directly. */
export function parseClaudeStockProxy(raw: string | undefined) {
  if (!raw || raw.trim() !== raw || /[\x00-\x1f\x7f]/.test(raw)) return;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) ||
        !url.port || Number(url.port) < 1024 || url.pathname !== "/" || url.search || url.hash)
      return;
    const credentials = url.username || url.password
      ? [raw, url.href, ...[url.username,url.password].filter(Boolean).flatMap(value => {
        try { return [value,decodeURIComponent(value)]; }
        catch { return [value]; }
      })] : [];
    return { raw, credentials };
  } catch { return; }
}
