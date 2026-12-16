import registry from "../../resources/assistant/skills/registry.json";
// A slash addresses a name in this chat's already-authorized catalogue.
// This module deals only in names: it cannot open a file or grant a tool.
type UserSkill = { name: string; skillName: string; folderName: string };
type Source = "builtin" | "external";
export type SkillSlashOption = {
  command: string;
  label: string;
  folder?: string;
};
export type SkillSlashResult =
  | { kind: "match"; id: string; source: Source; args: string }
  | { kind: "ambiguous"; commands: string[] };
type Row = {
  id: string;
  source: Source;
  short: string;
  qualified: string;
  label: string;
  folder?: string;
};
const key = (s: string) => s.normalize("NFC").toLowerCase();
function slug(s: string): string {
  return (
    key(s)
      .replace(/[^\p{L}\p{M}\p{N}_.-]+/gu, "-")
      .replace(/^[^\p{L}\p{N}]+|[-.]+$/gu, "") || "skill"
  );
}
function catalogue(
  builtins: readonly string[],
  external: readonly UserSkill[],
) {
  const rows: Row[] = [
    ...builtins.map((id) => ({
      id,
      source: "builtin" as const,
      label: id,
      short: key(id),
      qualified: "goga-desktop:" + key(id),
    })),
    ...external.map((s) => ({
      id: s.name,
      source: "external" as const,
      label: s.skillName,
      folder: s.folderName,
      short: slug(s.skillName),
      qualified: slug(s.folderName) + ":" + slug(s.skillName),
    })),
  ];
  // Keep built-in help IDs authoritative even if a user folder contains the same skill name.
  // The external item keeps its qualified command and unique-ID form.
  const helpAliases = new Set(rows.filter(r => r.source === "builtin" && r.id.startsWith("goga-ui-"))
    .flatMap(r => [r.short, r.qualified, "skill-id:" + r.id]));
  const names = new Map<string, Row[]>();
  for (const row of rows) {
    // Keep the unique-ID namespace available even when a folder has the same name.
    for (const alias of [
      row.short,
      ...(!row.qualified.startsWith("skill-id:") ? [row.qualified] : []),
      "skill-id:" + row.id,
    ]) {
      if (row.source === "external" && helpAliases.has(alias)) continue;
      const matches = names.get(alias);
      if (!matches) names.set(alias, [row]);
      else if (!matches.includes(row)) matches.push(row);
    }
  }
  const command = (row: Row) =>
    "/" +
    ([row.short, row.qualified, "skill-id:" + row.id].find(
      (alias) =>
        names.get(alias)?.length === 1 && names.get(alias)?.[0] === row,
    ) ?? "skill-id:" + row.id);
  return { rows, names, command };
}
export function listSkillSlashCommands(
  builtins: readonly string[],
  external: readonly UserSkill[],
): SkillSlashOption[] {
  const { rows, command } = catalogue(builtins, external);
  return rows
    .filter(row => row.source === "external")
    .map((row) => ({
      command: command(row),
      label: row.label,
      ...(row.folder && { folder: row.folder }),
    }))
    .sort((a, b) => a.command.localeCompare(b.command));
}
export function resolveSkillSlash(
  text: string,
  builtins: readonly string[],
  external: readonly UserSkill[],
): SkillSlashResult | undefined {
  // Only a command at the beginning of a user message, never a URL, a file
  // path, a quoted example or a slash mentioned in prose, is an invocation.
  const match =
    /^ {0,3}\/([\p{L}\p{N}][\p{L}\p{M}\p{N}_.:-]*)(?:\r\n|\s|$)/u.exec(text);
  if (!match) return;
  const { names, command } = catalogue(builtins, external);
  const candidates = names.get(key(match[1]));
  if (!candidates?.length) return;
  if (candidates.length !== 1)
    return { kind: "ambiguous", commands: candidates.map(command).sort() };
  const { id, source } = candidates[0];
  return { kind: "match", id, source, args: text.slice(match[0].length) };
}

/** Metadata only. The build checks these IDs against both packaged harnesses. */
export const desktopSkillSlashIds: readonly string[] = Object.freeze(registry.skills.map(row => row.id));
