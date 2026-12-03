import { isMap, isScalar, isSeq, parseDocument } from "yaml";

/** Safe container shape only. Never materialize YAML aliases, templates, custom
 * tags or resolved environment/profile values. The original buffer stays local. */
export function profileShape(
  text: string,
  range?: { from: number; to: number },
) {
  const keys: { path: string; type: string }[] = [];
  if (!text.trim()) return { keys, partial: false };
  if (text.length > 16000) return { keys, partial: true };
  let partial = false,
    visited = 0;
  try {
    const doc = parseDocument(text, {
      schema: "core",
      strict: true,
      logLevel: "silent",
      prettyErrors: false,
    });
    if (doc.errors.length || !isMap(doc.contents))
      return { keys, partial: true };
    const walk = (node: unknown, prefix: string, depth: number) => {
      if (depth > 6 || !isMap(node)) {
        partial = true;
        return;
      }
      for (const p of node.items) {
        if (++visited > 120) {
          partial = true;
          break;
        }
        if (
          !isScalar(p.key) ||
          !/^[_a-z][a-z\d_.-]{0,62}$/i.test(String(p.key.value))
        ) {
          partial = true;
          continue;
        }
        const name = String(p.key.value),
          path = prefix ? prefix + "." + name : name;
        const value = p.value;
        const type = isMap(value)
          ? "mapping"
          : isSeq(value)
            ? "sequence"
            : isScalar(value)
              ? value.value === null
                ? "null"
                : typeof value.value
              : "unknown";
        if (
          !range ||
          (p.key.range &&
            range.from <
              (p.value &&
              typeof p.value === "object" &&
              "range" in p.value &&
              Array.isArray(p.value.range)
                ? p.value.range[1]
                : p.key.range[1]) &&
            range.to > p.key.range[0])
        )
          keys.push({ path, type });
        if (isMap(value)) {
          if (
            /^(?:env|environment|secrets|credentials)$|token|password|api.key/i.test(
              name,
            )
          ) {
            partial = true;
            continue;
          }
          walk(value, path, depth + 1);
        }
      }
    };
    walk(doc.contents, "", 0);
    return { keys, partial };
  } catch {
    return { keys: [], partial: true };
  }
}
