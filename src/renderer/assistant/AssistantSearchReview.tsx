import { FileSearch, Search } from "lucide-react";
import { t } from "../../shared/i18n";
import type { MessageKey } from "../../shared/locale-packs.generated";
import { AssistantToolReview } from "./AssistantToolReview";

type SearchKind = "grep" | "glob";
const fieldLabels = new Map<string, MessageKey>([
  ["path", "assistant.searchScope"], ["glob", "assistant.searchFileMask"], ["include", "assistant.searchFileMask"],
  ["output_mode", "assistant.searchOutput"], ["head_limit", "assistant.searchResultLimit"],
  ["limit", "assistant.searchResultLimit"], ["offset", "assistant.searchOffset"], ["type", "assistant.searchFileType"],
]);
const outputLabels = new Map<string, MessageKey>([
  ["files_with_matches", "assistant.searchMatchingFiles"], ["content", "assistant.searchMatchingLines"],
  ["count", "assistant.searchMatchCount"],
]);
const printable = (text:string) => !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text);

// The native adapters attest the tool name; the connection is not a UI input.
// All supplied options stay visible (including false, 0 and unknown flags).
// If the exact request cannot be represented, leave the existing raw review.
export function parseSearchReview(kind:SearchKind, detail:string) {
  const prefix = kind+"\n", raw = detail.startsWith(prefix) ? detail.slice(prefix.length) : detail;
  try {
    const obj:unknown = JSON.parse(raw);
    if (!obj || typeof obj!=="object" || Array.isArray(obj) || !Object.hasOwn(obj,"pattern")) return;
    const args = obj as Record<string,unknown>, pattern=args.pattern;
    if (typeof pattern!=="string" || !pattern.length || !printable(pattern)) return;
    const fields:Array<{key:string;value:string}>=[];
    for (const [key,v] of Object.entries(args)) {
      if (key==="pattern") continue;
      if (!key || !printable(key) || !(typeof v==="string" && printable(v) ||
          typeof v==="boolean" || typeof v==="number" && Number.isSafeInteger(v))) return;
      fields.push({key, value:v==="" ? '""' : String(v)});
    }
    return {kind,pattern,raw,fields};
  } catch { return; }
}

export function AssistantSearchReview({kind,pattern,raw,fields}:NonNullable<ReturnType<typeof parseSearchReview>>) {
  return <AssistantToolReview kind="search" icon={kind==="grep" ? <Search size={18}/> : <FileSearch size={18}/>}
    title={pattern} raw={raw}>
    {fields.length>0 && <dl className="assistant-search-fields">{fields.map(({key,value})=>{
      const label=fieldLabels.get(key), display=key==="output_mode" && outputLabels.get(value);
      return <div key={key}><dt>{label ? t(label) : <code><bdi>{key}</bdi></code>}</dt>
        <dd>{display ? t(display) : <code><bdi>{value}</bdi></code>}</dd></div>;
    })}</dl>}
  </AssistantToolReview>;
}
