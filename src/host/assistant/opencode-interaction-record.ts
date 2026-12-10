import { createHash } from "node:crypto";
import { nativeDirectExecReviewBytes } from "./opencode-patch-limits";
import { isOverviewPath } from "../../shared/project-overview";

import { NATIVE_INSPECTION_TOOLS, type NativeInspectionTool } from "../../shared/assistant";

export type OpenCodeActionLabel = NativeInspectionTool | "patch" | "shell" | "websearch" | "webfetch" | "stock_edit" | "stock_exec";
const labels = new Set<OpenCodeActionLabel>([...NATIVE_INSPECTION_TOOLS,"patch", "shell", "websearch", "webfetch", "stock_edit", "stock_exec"]);
const maxDetailBytes = 128 * 1024;
const domain = "goga-desktop/opencode-qualified-action/v1";

export function isOpenCodeActionFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

/** Identity of a host-qualified action, not an authorization. Keep it inside
 * the authenticated turn record; a digest is not a redaction of the input.
 * Detail is an exact, locale-independent execution identity. Include a content
 * revision if the same tool arguments mean a different action after a write. */
export function openCodeActionFingerprint({ label, path, detail }: Readonly<{
  label: OpenCodeActionLabel;
  path?: string;
  detail: string;
}>): string {
  const budget = label === "stock_exec" ? nativeDirectExecReviewBytes : maxDetailBytes;
  if (!labels.has(label) || (label === "patch" && path === undefined) ||
      (path !== undefined && (!isOverviewPath(path) || path.length > 512 || /\p{Cs}/u.test(path))) ||
      typeof detail !== "string" || !detail.length || detail.length > budget ||
      Buffer.byteLength(detail) > budget)
    throw TypeError("Invalid OpenCode action identity");
  // A versioned array avoids optional-field/order/escaping or delimiter aliases.
  return createHash("sha256").update(JSON.stringify([domain, label, path ?? null, detail]), "utf8").digest("hex");
}
