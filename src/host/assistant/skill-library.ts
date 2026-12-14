import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { t } from "../../shared/i18n";
import { desktopSkillSlashIds, resolveSkillSlash } from "../../shared/assistant-skill-command";
import type {
  AssistantSkillExclusions,
  AssistantSkillFolder,
} from "../../shared/assistant";
import {
  TerminalPrivateFile,
  PrivateFileError,
} from "../terminal-private-file";

const messages = {
  get invalid() {
    return t("assistantHost.invalid");
  },
  get conflict() {
    return t("assistantHost.changed");
  },
  get unavailable() {
    return t("assistantHost.unavailable");
  },
};
const fail = (): never => {
  throw new PrivateFileError(t("assistant.skillFolderUnavailable"));
};
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const component = z
  .string()
  .min(1)
  .refine((s) => s !== "." && s !== ".." && !/[/\u0000-\u001F\u007F]/u.test(s));
const folderLabel = z
  .string()
  .trim()
  .min(1)
  .max(96)
  .refine((s) => !/[\u0000-\u001F\u007F]/u.test(s));
const source = z.strictObject({
  id: z.uuid(),
  name: folderLabel,
  path: z
    .string()
    .refine((p) => path.isAbsolute(p) && path.normalize(p) === p && p !== "/"),
});
type Source = z.infer<typeof source>;
const saved = z.array(source);
const ref = z.strictObject({
  id: z.uuid(),
  name: component,
  single: z.boolean(),
});
type SkillRef = z.infer<typeof ref>;
const remembered = z.strictObject({
  generation: z.number().int().nonnegative(),
  refs: z.array(ref),
});
export const skillExclusionsSchema = z.record(
  z.uuid(),
  z.union([z.literal(false), z.array(component)]),
);
export interface ExternalChatSkill {
  readonly name: string;
  readonly path: string;
  readonly skillName: string;
  readonly folderName: string;
  /** Only call at a user-approved tool execution (or in Auto), not during discovery. */
  readonly read: () => Promise<string>;
}
/** Classification is local to this chat; do not reveal folder aliases to an LLM or open a marker for disambiguation. */
export function ambiguousChatSkill(question: string, skills: readonly ExternalChatSkill[]) {
  if (!skills.length) return;
  const result = resolveSkillSlash(question, desktopSkillSlashIds, skills);
  return result?.kind === "ambiguous" ? result.commands : undefined;
}
const absent = (e: unknown) =>
  ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "");
async function isMarker(file: string) {
  try {
    const st = await lstat(file);
    return st.isFile() && st.nlink === 1;
  } catch (e) {
    if (absent(e)) return false;
    throw e;
  }
}
// Scan only marker metadata, never frontmatter, executable scripts or file bodies.
async function discover(folder: Source): Promise<SkillRef[]> {
  const sameDirectory = async () => {
    const st = await lstat(folder.path, { bigint: true });
    if (!st.isDirectory() || (await realpath(folder.path)) !== folder.path)
      return fail();
    return [st.dev, st.ino].join(":");
  };
  const before = await sameDirectory();
  if (await isMarker(path.join(folder.path, "SKILL.md"))) {
    if ((await sameDirectory()) !== before) return fail();
    return [
      {
        id: folder.id,
        name: component.parse(path.basename(folder.path)),
        single: true,
      },
    ];
  }
  const found: SkillRef[] = [];
  for (const child of await readdir(folder.path, { withFileTypes: true })) {
    if (!child.isDirectory() || !component.safeParse(child.name).success)
      continue;
    if (await isMarker(path.join(folder.path, child.name, "SKILL.md")))
      found.push({ id: folder.id, name: child.name, single: false });
  }
  if ((await sameDirectory()) !== before) return fail();
  return found.sort((a, b) => a.name.localeCompare(b.name));
}
function wireName(skill: SkillRef) {
  const slug =
    skill.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 36)
      .replace(/^-+|-+$/g, "") || "skill";
  return (
    "user-" +
    slug +
    "-" +
    digest(JSON.stringify([skill.id, skill.name, skill.single])).slice(0, 16)
  );
}
/** Validate the canonical path and the open file identity around a no-follow read. Renames between calls are allowed (git pull);
 * a changed path or link during a read must not publish bytes from a different object. */
async function readMarker(file: string, checkRegistered: () => Promise<void>) {
  const candidate = async () => {
    if ((await realpath(file)) !== file) return fail();
    const pre = await lstat(file, { bigint: true });
    if (!pre.isFile() || pre.nlink !== 1n) return fail();
    return pre;
  };
  await checkRegistered();
  const before = await candidate();
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = await handle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      opened.nlink !== 1n ||
      opened.ino !== before.ino ||
      opened.dev !== before.dev
    )
      return fail();
    const value = await handle.readFile("utf8");
    const after = await candidate();
    if (
      after.ino !== opened.ino ||
      after.dev !== opened.dev ||
      after.ctimeNs !== opened.ctimeNs
    )
      return fail();
    await checkRegistered();
    return value;
  } finally {
    await handle.close();
  }
}
export class AssistantSkillLibrary {
  private readonly registry: TerminalPrivateFile;
  private pending?: Source;
  // Volatile connections never put their chat membership on disk.
  private readonly volatile = new Map<
    string,
    { generation: number; refs: SkillRef[] }
  >();
  constructor(private readonly home: string) {
    this.registry = new TerminalPrivateFile(
      home,
      "assistant-skill-folders",
      messages,
    );
  }
  private sources() {
    return this.registry.run((raw) => ({
      value: raw ? saved.parse(JSON.parse(raw)) : [],
    }));
  }
  private async view(s: Source): Promise<AssistantSkillFolder> {
    try {
      return {
        ...s,
        skills: (await discover(s)).map(({ name }) => ({ name })),
      };
    } catch {
      return { ...s, skills: [], unavailable: true };
    }
  }
  async list() {
    return Promise.all((await this.sources()).map((s) => this.view(s)));
  }
  async pick(raw: string) {
    this.pending = undefined;
    const actual = await realpath(raw);
    const folder = source.parse({
      id: randomUUID(),
      name: path.basename(actual).slice(0, 96),
      path: actual,
    });
    const found = await this.view(folder);
    this.pending = folder;
    return found;
  }
  async add(id: string, name: string) {
    const picked = this.pending;
    if (!picked || picked.id !== id)
      throw new PrivateFileError(t("assistant.skillAttachError"));
    const folder = source.parse({ ...picked, name });
    if (!(await discover(folder)).length)
      throw new PrivateFileError(t("assistant.skillFolderEmpty"));
    await this.registry.run((raw) => {
      const rows = raw ? saved.parse(JSON.parse(raw)) : [];
      if (rows.some((x) => x.path === folder.path))
        throw new PrivateFileError(t("assistant.skillFolderDuplicate"));
      if (
        rows.some(
          (x) => x.name.toLocaleLowerCase() === folder.name.toLocaleLowerCase(),
        )
      )
        throw new PrivateFileError(t("assistant.skillFolderNameTaken"));
      return { value: undefined, next: [...rows, folder] };
    });
    if (this.pending === picked) this.pending = undefined;
  }
  async remove(id: string) {
    z.uuid().parse(id);
    await this.registry.run((raw) => ({
      value: undefined,
      next: (raw ? saved.parse(JSON.parse(raw)) : []).filter(
        (x) => x.id !== id,
      ),
    }));
  }
  async forChat(
    key: string,
    generation: number,
    exclusions: AssistantSkillExclusions = {},
    volatile = false,
  ): Promise<readonly ExternalChatSkill[]> {
    const file = volatile
      ? undefined
      : new TerminalPrivateFile(
          this.home,
          `assistant-skill-chat-${digest(key)}`,
          messages,
        );
    const stored = file
      ? await file.run((raw) => ({
          value: raw ? remembered.parse(JSON.parse(raw)) : undefined,
        }))
      : this.volatile.get(key);
    let refs: SkillRef[];
    const sources = await this.sources();
    if (stored && stored.generation === generation) refs = stored.refs;
    else {
      refs = (
        await Promise.all(
          sources.map(async (s) => {
            const skip = exclusions[s.id];
            if (skip === false) return [];
            try {
              return (await discover(s)).filter((r) => !skip?.includes(r.name));
            } catch {
              return [];
            }
          }),
        )
      ).flat();
      const next = { generation, refs };
      if (file)
        refs = await file.run((raw) => {
          const existing = raw ? remembered.parse(JSON.parse(raw)) : undefined;
          if (existing && existing.generation === generation)
            return { value: existing.refs };
          if (existing && existing.generation > generation)
            throw new PrivateFileError(t("assistantHost.changed"));
          return { value: refs, next };
        });
      else this.volatile.set(key, next);
    }
    const folders = new Map(sources.map((s) => [s.id, s]));
    return refs.flatMap((r) => {
      const s = folders.get(r.id);
      if (!s) return [];
      const marker = path.join(
        s.path,
        ...(r.single ? [] : [r.name]),
        "SKILL.md",
      );
      return [
        {
          name: wireName(r),
          skillName: r.name,
          folderName: s.name,
          path: marker,
          read: async () => {
            try {
              return await readMarker(marker, async () => {
                if (
                  !(await this.sources()).some(
                    (current) => current.id === s.id && current.path === s.path,
                  )
                )
                  fail();
              });
            } catch {
              return fail();
            }
          },
        },
      ];
    });
  }
}
