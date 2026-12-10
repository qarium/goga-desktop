import { FileText } from "lucide-react";
import { t } from "../../shared/i18n";
import { AssistantToolReview } from "./AssistantToolReview";

const visibleString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.trim() === value && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);

export function parseReadReview(detail: string) {
  const openCode = detail.startsWith("read\n");
  const raw = openCode ? detail.slice("read\n".length) : detail;
  const pathKey = openCode ? "path" : "file_path";
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const args = parsed as Record<string, unknown>;
    // Never conceal unrepresented options on the surface where the user gives consent.
    if (Object.keys(args).some(key => ![pathKey, "offset", "limit", "pages"].includes(key))) return;
    const path = args[pathKey];
    const { offset, limit, pages } = args;
    if (!visibleString(path) || path.endsWith("/") ||
        (offset !== undefined && (typeof offset !== "number" || !Number.isSafeInteger(offset))) ||
        (limit !== undefined && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0)) ||
        (pages !== undefined && !visibleString(pages))) return;
    return { raw, path, name: path.slice(path.lastIndexOf("/") + 1), offset, limit, pages };
  } catch { /* Unknown format: leave the original approval detail visible. */ }
}

export function AssistantReadReview({ raw, path, name, offset, limit, pages }: NonNullable<ReturnType<typeof parseReadReview>>) {
  return <AssistantToolReview kind="read" icon={<FileText size={18} />} title={name} raw={raw}>
    {path !== name && <p className="assistant-read-path"><code><bdi>{path}</bdi></code></p>}
    {(offset !== undefined || limit !== undefined || pages !== undefined) && <dl className="assistant-read-range">
      {offset !== undefined && <div><dt>{t("assistant.readOffset")}</dt><dd>{offset}</dd></div>}
      {limit !== undefined && <div><dt>{t("assistant.readLimit")}</dt><dd>{limit}</dd></div>}
      {pages !== undefined && <div><dt>{t("assistant.readPages")}</dt><dd><bdi>{pages}</bdi></dd></div>}
    </dl>}
  </AssistantToolReview>;
}
