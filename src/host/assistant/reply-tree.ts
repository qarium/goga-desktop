import { z } from "zod";
import {
  overviewDirectorySchema,
  overviewPathSchema,
} from "../../shared/project-overview";
import type { AssistantPrompt } from "../../shared/assistant";
const data = z
  .object({
    directory: overviewDirectorySchema,
    selected: z.array(overviewPathSchema).max(64),
    entries: z
      .array(
        z.object({
          path: overviewPathSchema,
          kind: z.enum(["file", "directory"]),
        }),
      )
      .max(512),
    partial: z.boolean(),
  })
  .strict();
const operation = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("move"),
      path: overviewPathSchema,
      destination: overviewPathSchema,
    })
    .strict(),
  z.object({ kind: z.literal("delete"), path: overviewPathSchema }).strict(),
]);
const key = (p: string) => p.normalize("NFC").toLowerCase();
export function approvedTreeReply(p: AssistantPrompt, raw: unknown) {
  if (p.intent !== "overview.file-tree") return;
  const packets = p.attachments.filter(
    (a) => a.kind === "tree-plan" || a.kind === "tree-search",
  );
  if (packets.length !== 1) return;
  let input: unknown;
  try {
    input = JSON.parse(packets[0].text);
  } catch {
    return;
  }
  const result = data.safeParse(input);
  if (!result.success) return;
  const { entries, directory } = result.data,
    known = new Map(entries.map((e) => [e.path, e.kind]));
  const inside = (p: string) => !directory || p.startsWith(directory + "/");
  const sources = entries
    .filter((e) => inside(e.path) && e.kind === "file")
    .map((e) => e.path);
  const out: { sources: string[]; operations?: z.infer<typeof operation>[] } = {
    sources,
  };
  if (packets[0].kind !== "tree-plan") return out;
  const parsed = z.array(operation).min(1).max(12).safeParse(raw);
  if (!parsed.success) return out;
  const occupied = new Set(entries.map((e) => key(e.path))),
    touched = new Set<string>();
  for (const op of parsed.data) {
    if (!sources.includes(op.path) || touched.has(key(op.path))) return out;
    touched.add(key(op.path));
    if (op.kind === "move") {
      const dest = op.destination,
        parent = dest.split("/").slice(0, -1).join("/");
      if (
        !inside(dest) ||
        occupied.has(key(dest)) ||
        touched.has(key(dest)) ||
        (parent !== directory && known.get(parent) !== "directory")
      )
        return out;
      occupied.add(key(dest));
      touched.add(key(dest));
    }
  }
  return { ...out, operations: parsed.data };
}
