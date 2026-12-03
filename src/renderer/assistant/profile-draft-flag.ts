import { isMap, isScalar, parseAllDocuments, type YAMLMap } from "yaml";
import {
  parseAssistantProfilePatch,
  type AssistantProfilePatch,
} from "../../shared/assistant-profile-patch";

function inspectProfile(
  raw: string,
  parent: readonly string[],
): YAMLMap | undefined {
  if (!raw.trim() || raw.length > 16000 || /[\u0000\r](?!\n)/.test(raw)) return;
  // A second document, directives with custom tags, or an invalid mapping is
  // not a candidate for source-preserving insertion. Never resolve aliases.
  let doc;
  try {
    const docs = parseAllDocuments(raw, {
      strict: true,
      schema: "core",
      logLevel: "silent",
      prettyErrors: false,
    });
    if(docs.length!==1)return;doc=docs[0];
  } catch {
    return;
  }
  if (doc.errors.length || doc.warnings.length || !isMap(doc.contents)) return;
  let m: YAMLMap = doc.contents;
  for (let i = 0; ; i++) {
    if (
      m.tag ||
      m.flow ||
      m.anchor ||
      !m.items.length ||
      !m.range ||
      !m.items.every(
        (p) =>
          isScalar(p.key) &&
          typeof p.key.value === "string" &&
          p.key.value !== "<<",
      )
    )
      return;
    if (i === parent.length) return m;
    const child: unknown = m.get(parent[i], true);
    if (!isMap(child)) return;
    m = child;
  }
}
export const canOfferMaskedProfileFlag = (raw: string): boolean =>
  !!inspectProfile(raw, []);

/** Insert exactly one literal line into a block mapping. Reformatting the
 * entire YAML would alter comments, quoting and unrelated private values. */
export function applyMaskedProfileFlag(
  raw: string,
  proposal: AssistantProfilePatch,
): string | null {
  const patch = parseAssistantProfilePatch(proposal);
  if (!patch) return null;
  const map = inspectProfile(raw, patch.parent);
  if (!map || !map.range || map.has(patch.key)) return null;
  const first = map.items[0]?.key;
  if (!isScalar(first) || !first.range) return null;
  const start = first.range[0],
    offset = map.range[1];
  const indent = raw.slice(raw.lastIndexOf("\n", start - 1) + 1, start);
  if (
    !/^ *$/.test(indent) ||
    indent.length > 48 ||
    offset < start ||
    offset > raw.length
  )
    return null;
  const newline = raw.includes("\r\n") ? "\r\n" : "\n";
  if (newline === "\r\n" && /(^|[^\r])\n/.test(raw)) return null;
  const atLine = offset > 0 && raw[offset - 1] === "\n";
  if (!atLine && offset !== raw.length) return null;
  const addition =
    (atLine ? "" : newline) +
    indent +
    patch.key +
    ": " +
    String(patch.value) +
    (atLine ? newline : "");
  const next = raw.slice(0, offset) + addition + raw.slice(offset);
  const verified = inspectProfile(next, patch.parent),
    entry = verified?.get(patch.key, true);
  return verified?.items.length === map.items.length + 1 &&
    isScalar(entry) &&
    entry.value === patch.value
    ? next
    : null;
}
