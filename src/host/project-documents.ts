import { DOCUMENT_SAVE_CONFLICT_PREFIX } from "../shared/project-documents";
import { isAssistantCatalogDocumentName } from "../shared/assistant";
import { t as tr } from "../shared/i18n";
import {
  isOverviewPath, OVERVIEW_WHOLE_BYTES, overviewSearchQuerySchema, overviewOffsetSchema,
  overviewPageAnchorSchema, overviewSearchDirectionSchema,
  type OverviewFile, type OverviewPageAnchor, type OverviewSearchDirection,
} from "../shared/project-overview";
import { findText, readTextPage } from "./overview-text-paging";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { validateYaml } from "./yaml-validation";
import { constants, type Stats } from "node:fs";
import {
  lstat,
  mkdir,
  realpath,
  open,
  opendir,
  rename,
  unlink,
  link,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { isMap, parseAllDocuments } from "yaml";
import {
  renamedProjectDocumentTarget,
  isProjectDockerfilePath,
  isProjectWorkflowName,
  projectWorkflowAliasKey,
  isProjectToolName,
  isProjectToolPath,
} from "../shared/project-documents";
import type {
  ProjectDocument,
  ProjectDocumentTarget,
  ProjectTool,
  ProjectToolEntry,
  ProjectWorkflow,
  ProjectPipeline,
  ProjectProfile,
} from "../shared/project-documents";

import type { DeletionResult, TrashItem } from "../shared/document-deletion";
import { isPersonalProfileName } from "../shared/document-deletion";
type SourceDocumentTarget =
  ProjectDocumentTarget | { kind: "source"; path: string };

const MIB = 1024 * 1024;
const MAX_BYTES = MIB;
const tooLarge = () => new NotEditable(tr("host.theFileExceedsThe1MibLimit"));
const MAX_DEPTH = 16;
const MAX_ENTRIES = 2048;
const yamlName = /\.ya?ml$/;
const absent = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === "ENOENT";
const changed = () =>
  new Error(tr("host.theFileOrItsDirectoryChangedExternallyOpenTheDocument"));
// Only pre-write version mismatches can guarantee that no replacement happened.
// Keep identity/post-write uncertainty errors distinct rather than promising rollback.
const saveConflict = () => new Error(
  DOCUMENT_SAVE_CONFLICT_PREFIX + tr("host.saveConflictTheFileChangedAfterItWasOpenedThe"),
);
class NotEditable extends Error {}
interface DirectoryIdentity {
  path: string;
  info: Stats;
}
export interface SourceRootIdentity {
  dev: bigint;
  ino: bigint;
}
interface SourceWriteGuard {
  expectedRoot: SourceRootIdentity;
  beforePublish: () => void;
}
interface WorkspaceCreationScope extends SourceWriteGuard {
  mode: "create-file";
  allowParentCreation?: boolean;
}
interface ReadResult {
  document: ProjectDocument;
  info?: Stats;
  directories: DirectoryIdentity[];
}
// Shared across HostService instances; key by directory dev/inode, not caller spelling.
// Flat source documents use the registered root, even before their parent directories exist.
// Case/Unicode aliases share the queue even across atomic leaf replacement. This
// deliberately serializes different documents in the same directory too; different
// directories remain independent. Leaf inode is not stable enough for a mutex key.
const saves = new Map<string, Promise<unknown>>();

type FlatDocumentKind = "workflow" | "pipeline" | "profile";
type FlatDocumentTarget = Extract<
  SourceDocumentTarget,
  { kind: FlatDocumentKind }
>;
function isFlatDocument(
  target: SourceDocumentTarget,
): target is FlatDocumentTarget {
  return (
    target.kind === "workflow" ||
    target.kind === "pipeline" ||
    target.kind === "profile"
  );
}
const flatDirectory = (kind: FlatDocumentKind) => `.goga/${kind}s`;

function relativePath(target: SourceDocumentTarget): string {
  if (target?.kind === "source") {
    if (!isOverviewPath(target.path)) throw Error(tr("host.invalidFilePath"));
    return target.path;
  }
  if (!target || typeof target !== "object")
    throw new Error(tr("host.invalidProjectDocument"));
  if (target.kind === "dockerfile") {
    if (!isProjectDockerfilePath(target.path))
      throw new Error(tr("host.invalidDockerfilePath"));
    return target.path;
  }
  if (target.kind === "config") return ".goga/config.yml";
  if (isFlatDocument(target)) {
    if (
      !(target.kind === "profile"
        ? isPersonalProfileName(target.name)
        : isProjectWorkflowName(target.name))
    )
      throw new Error(
        tr("host.invalidValue1Name", { value1: target.kind === "profile" ? tr("host.profile") : target.kind === "pipeline" ? tr("host.pipeline") : tr("host.workflow") }),
      );
    return `${flatDirectory(target.kind)}/${target.name}.yml`;
  }
  if (
    target.kind !== "tool" ||
    !isProjectToolName(target.tool) ||
    !isProjectToolPath(target.path)
  )
    throw new Error(tr("host.invalidToolDocumentPath"));
  if (!yamlName.test(target.path))
    throw new NotEditable(tr("host.onlyYamlAndYmlFilesCanBeEdited"));
  return `.goga/tools/${target.tool}/${target.path}`;
}
const sameIdentity = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const sameFile = (a: Stats, b: Stats) =>
  sameIdentity(a, b) &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs &&
  a.ctimeMs === b.ctimeMs &&
  a.mode === b.mode &&
  a.nlink === b.nlink;

/** Never create directories. Snapshot every ancestor, including those above the registered root. */
async function directories(
  root: string,
  relative: string,
  allowMissing = false,
  expectedRoot?: SourceRootIdentity,
): Promise<{ identities: DirectoryIdentity[]; missing: boolean }> {
  if (!path.isAbsolute(root) || path.resolve(root) !== root)
    throw new Error(tr("host.theProjectPathChangedAddTheProjectAgain"));
  const result: DirectoryIdentity[] = [];
  const destination = path.join(root, relative);
  let cursor = path.parse(destination).root;
  for (const part of destination.slice(cursor.length).split(path.sep)) {
    cursor = path.join(cursor, part);
    let info: Stats;
    try {
      info = await lstat(cursor);
    } catch (error) {
      if (allowMissing && absent(error) && cursor.startsWith(root + path.sep))
        return { identities: result, missing: true };
      throw error;
    }
    if (info.isSymbolicLink())
      throw new Error(tr("host.symbolicLinksAreNotAllowed"));
    if (!info.isDirectory())
      throw new Error(tr("host.expectedARegularProjectDirectory"));
    if (
      expectedRoot && cursor === root &&
      (BigInt(info.dev) !== expectedRoot.dev || BigInt(info.ino) !== expectedRoot.ino)
    ) throw changed();
    result.push({ path: cursor, info });
  }
  if ((await realpath(root)) !== root) throw changed();
  return { identities: result, missing: false };
}
async function verifyDirectories(identities: DirectoryIdentity[]) {
  for (const entry of identities) {
    const current = await lstat(entry.path);
    if (
      !current.isDirectory() ||
      current.isSymbolicLink() ||
      !sameIdentity(current, entry.info)
    )
      throw changed();
  }
}
function editable(info: Stats, maxBytes = MAX_BYTES) {
  if (info.isSymbolicLink())
    throw new NotEditable(tr("host.symbolicLinksAreNotAllowed"));
  if (!info.isFile())
    throw new NotEditable(tr("host.onlyRegularFilesCanBeEdited"));
  if (info.nlink !== 1)
    throw new NotEditable(tr("host.hardLinkedFilesAreNotAllowed"));
  if (info.size > maxBytes) throw tooLarge();
}
function decode(bytes: Uint8Array, rawSource = false) {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    throw new NotEditable(tr("host.theFileIsNotValidUtf8"));
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text))
    throw new NotEditable(tr("host.binaryDataCannotBeEdited"));
  if (rawSource && /[\x80-\x9f]/.test(text))
    throw new NotEditable(tr("host.invalidC1ControlCharactersInSource"));
  return text;
}
function version(bytes: Buffer, info: Stats, ancestors: DirectoryIdentity[]) {
  // Covers exact bytes AND file identity: replacing a file with identical bytes is a conflict too.
  return createHash("sha256")
    .update(bytes)
    .update(
      JSON.stringify([
        info.dev,
        info.ino,
        info.size,
        info.mtimeMs,
        info.ctimeMs,
        info.mode,
        info.nlink,
        ancestors.map(({ info }) => [info.dev, info.ino]),
      ]),
    )
    .digest("hex");
}
async function read(
  root: string,
  relative: string,
  allowMissing: boolean,
  rawSource = false,
  allowMissingLeaf = allowMissing,
  expectedRoot?: SourceRootIdentity,
  maxBytes = MAX_BYTES,
): Promise<ReadResult> {
  const parent = await directories(root, path.dirname(relative), allowMissing, expectedRoot);
  const missing = (): ReadResult => ({
    document: {
      text: "",
      version: "missing",
      relativePath: relative,
      exists: false,
    },
    directories: parent.identities,
  });
  if (parent.missing) {
    await verifyDirectories(parent.identities);
    return missing();
  }
  const file = path.join(root, relative);
  let initial: Stats;
  try {
    initial = await lstat(file);
  } catch (error) {
    if (allowMissingLeaf && absent(error)) {
      await verifyDirectories(parent.identities);
      return missing();
    }
    throw error;
  }
  return withVerifiedFile(file, initial, parent.identities, maxBytes, async (handle, actual) => {
    const contents = await readWholeBytes(handle, actual.size, maxBytes);
    return {
      document: {
        text: decode(contents, rawSource),
        version: version(contents, actual, parent.identities),
        relativePath: relative,
        exists: true,
      },
      info: actual,
      directories: parent.identities,
    };
  });
}

/** All previews and all document readers share these identity checks. Keep the
 * fd open and verify its path and ancestors again before returning any result. */
async function withVerifiedFile<T>(file: string, initial: Stats, parents: DirectoryIdentity[], maxBytes: number,
  readFrom: (handle: FileHandle, actual: Stats) => Promise<T>): Promise<T> {
  editable(initial, maxBytes);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = await handle.stat();
    editable(actual, maxBytes);
    if (!sameFile(initial, actual)) throw changed();
    const result = await readFrom(handle, actual);
    const after = await handle.stat();
    await verifyDirectories(parents);
    const current = await lstat(file);
    if (!sameFile(actual, after) || !sameFile(actual, current) || current.isSymbolicLink()) throw changed();
    return result;
  } finally {
    await handle.close();
  }
}

async function readWholeBytes(handle: FileHandle, size: number, maxBytes: number): Promise<Buffer> {
  const bytes = Buffer.alloc(size + 1);
  let length = 0;
  while (length < bytes.length) {
    const {bytesRead} = await handle.read(bytes, length, bytes.length - length, length);
    if (!bytesRead) break;
    length += bytesRead;
  }
  if (length > maxBytes || length !== size) throw changed();
  return bytes.subarray(0, length);
}
export function saveProjectDocument(
  root: string,
  target: ProjectDocumentTarget,
  text: string,
  version: string,
  beforeMutation?: () => Promise<void>,
  journalPrepared?: (dev:number,ino:number)=>Promise<void>,
) {
  return saveSourceDocument(root, target, text, version, beforeMutation, undefined, { prepared: journalPrepared });
}
/** Journal-only recovery: restore previously read bytes, even if a profile was
 * being repaired from invalid YAML. The normal CAS, file, path, owner and byte
 * checks still apply. This is not a renderer-facing save operation. */
export function restoreProcessDocument(
  root: string, target: FlatDocumentTarget, text: string, version: string, guard: () => Promise<void>,
) {
  return saveSourceDocument(root, target, text, version, guard, undefined, { restoreOriginal: true });
}
/** The caller validates owner, path, sensitive content and format. Enter the
 * guarded create-only (atomic no-clobber) path, not the existing-file saver. */
export function createAssistantWorkspaceDocument(
  root: string,
  target: { kind: "pipeline" | "workflow"; name: string } | { kind: "source"; path: string },
  text: string, beforeMutation: () => Promise<void>,
  scope: Omit<WorkspaceCreationScope, "mode">,
) {
  if (typeof text !== "string" || Buffer.byteLength(text) > 65_536 ||
      (target.kind !== "source" && (!isAssistantCatalogDocumentName(target.name) ||
        /[\p{Cf}\u2028\u2029]/u.test(target.name) || !text.trim()))) throw Error(tr("assistantHost.invalid"));
  return saveSourceDocument(root, target, text, "missing", beforeMutation, { ...scope, mode: "create-file" });
}
export function savePersonalProfile(
  root: string,
  name: string,
  text: string,
  version: string,
) {
  return saveSourceDocument(root, { kind: "profile", name }, text, version);
}
export async function readPersonalProfile(
  root: string,
  name: string,
): Promise<ProjectDocument> {
  const target = { kind: "profile", name } as const;
  const relative = relativePath(target);
  return flatOperation(root, async () => {
    await assertFlatSpelling(root, "profile", name);
    return (await read(root, relative, true)).document;
  });
}

export async function readProjectDocument(
  root: string,
  target: ProjectDocumentTarget,
): Promise<ProjectDocument> {
  const relative = relativePath(target);
  const action = async () => {
    if (isFlatDocument(target))
      await assertFlatSpelling(root, target.kind, target.name);
    return (
      await read(root, relative, target.kind !== "tool", isFlatDocument(target))
    ).document;
  };
  return isFlatDocument(target) ? flatOperation(root, action) : action();
}
export function validateProjectDocumentText(
  text: unknown,
  target: SourceDocumentTarget,
): asserts text is string {
  if (
    typeof text !== "string" ||
    Buffer.byteLength(text) > MAX_BYTES ||
    Buffer.from(text).toString("utf8") !== text
  )
    throw new Error(tr("host.aUtf8DocumentOfUpTo1MibIs"));
  decode(Buffer.from(text), isFlatDocument(target) || target.kind === "source");
  // Goga owns workflow rendering and pipeline header/body semantics. Never parse
  // or normalize either raw source format in Desktop.
  if (target.kind === "profile") {
    validateYaml(text, "profile");
    return;
  }
  if (
    isFlatDocument(target) ||
    target.kind === "dockerfile" ||
    target.kind === "source"
  )
    return;
  const docs = parseAllDocuments(text, { uniqueKeys: true });
  if (docs.some((doc) => doc.errors.length))
    throw new Error(tr("host.invalidYamlSyntax"));
  if (
    target.kind === "config" &&
    (docs.length !== 1 || !isMap(docs[0].contents))
  )
    throw new Error(tr("host.theProjectConfigurationMustBeAYamlMapping"));
}

/**
 * Atomic same-directory replacement, with optimistic version + identity checks.
 * Node has no portable openat/renameat or compare-and-swap rename API: a hostile
 * same-user process can still swap ancestors or the leaf between the final check
 * and a path-based syscall. These checks narrow that race; they do not eliminate it.
 */
async function saveSourceDocument(
  root: string,
  target: SourceDocumentTarget,
  text: string,
  expectedVersion: string,
  beforeMutation?: () => Promise<void>,
  writeScope?: SourceWriteGuard | WorkspaceCreationScope,
  journal?: { prepared?: (dev: number, ino: number) => Promise<void>; restoreOriginal?: true },
): Promise<ProjectDocument> {
  const relative = relativePath(target),
    file = path.join(root, relative);
  const guardedCreate = writeScope && "mode" in writeScope;
  if (guardedCreate && (!["pipeline", "workflow", "source"].includes(target.kind) || expectedVersion !== "missing"))
    throw changed();
  const existingOnly = !!writeScope && !guardedCreate;
  // A native approval is an exact-file lease: its irreversible fence must
  // run once at the leaf link, never for implicit parent-directory creation.
  const existingParentOnly = guardedCreate && writeScope.allowParentCreation === false;
  const allowMissing =
    !existingOnly && (target.kind !== "tool" || expectedVersion === "missing");
  // Resolve an existing parent before queueing, then recheck every ancestor inside
  // the action so replacing the queued directory never silently retargets a save.
  const queuedParent = await directories(
    root,
    (isFlatDocument(target) && !existingParentOnly) || target.kind === "dockerfile"
      ? ""
      : path.dirname(relative),
    false,
    writeScope?.expectedRoot,
  );
  const parentIdentity = queuedParent.identities.at(-1)!.info;
  const queueKey = `${parentIdentity.dev}:${parentIdentity.ino}`;
  const action = async () => {
    await verifyDirectories(queuedParent.identities);
    validateProjectDocumentText(text, journal?.restoreOriginal && isFlatDocument(target) ? { kind: "source", path: relative } : target);
    if (
      typeof expectedVersion !== "string" || !expectedVersion ||
      (existingOnly && expectedVersion === "missing")
    ) throw changed();
    if (isFlatDocument(target))
      await assertFlatSpelling(root, target.kind, target.name, {
        creating: expectedVersion === "missing",
      });
    const initial = await read(
      root,
      relative,
      target.kind !== "tool",
      isFlatDocument(target) || target.kind === "source",
      allowMissing,
      writeScope?.expectedRoot,
    );
    if (initial.document.version !== expectedVersion) throw saveConflict();
    await beforeMutation?.();
    if (target.kind === "dockerfile")
      await createSourceDirectories(
        root,
        path.dirname(relative),
        initial.directories,
      );
    // Flat source directories may be created ONLY by an explicit, validated save.
    if (isFlatDocument(target) && !existingParentOnly)
      await createFlatDirectories(
        root,
        target.kind,
        initial.directories,
        guardedCreate ? writeScope.beforePublish : undefined,
      );
    // Configuration creation still requires an existing .goga. Tool saves may
    // create only the missing leaf; their validated parent must already exist.
    const parent = await directories(
      root, path.dirname(relative), false, writeScope?.expectedRoot,
    );
    await verifyDirectories(initial.directories);
    const tmp = path.join(
      path.dirname(file),
      `.goga-document-${randomUUID()}.tmp`,
    );
    let temporary: Stats | undefined;
    try {
      const handle = await open(
        tmp,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        initial.info ? initial.info.mode & 0o777 : 0o600,
      );
      try {
        temporary = await handle.stat();
        await verifyDirectories(parent.identities);
        await handle.writeFile(text, "utf8");
        if (initial.info) await handle.chmod(initial.info.mode & 0o777);
        await handle.sync();
        temporary = await handle.stat();
      } finally {
        await handle.close();
      }
      await verifyDirectories(initial.directories);
      await verifyDirectories(parent.identities);
      if (isFlatDocument(target))
        await assertFlatSpelling(root, target.kind, target.name, {
          creating: !initial.document.exists,
          stagingName: path.basename(tmp),
        });
      await journal?.prepared?.(temporary!.dev, temporary!.ino);
      await beforeMutation?.();
      const current = await read(
        root,
        relative,
        target.kind !== "tool",
        isFlatDocument(target) || target.kind === "source",
        allowMissing,
        writeScope?.expectedRoot,
      );
      if (current.document.version !== expectedVersion) throw saveConflict();
      const staged = await lstat(tmp);
      if (!staged.isFile() || !sameFile(staged, temporary!)) throw changed();
      await verifyDirectories(parent.identities);
      if (initial.document.exists) {
        const leaf = await lstat(file);
        if (!sameFile(leaf, current.info!) || leaf.isSymbolicLink())
          throw changed();
        writeScope?.beforePublish();
        await rename(tmp, file);
      } else {
        // link is an atomic no-clobber create; unlike rename, it never overwrites a new external file.
        writeScope?.beforePublish();
        await link(tmp, file);
        await unlink(tmp);
      }
      await verifyDirectories(parent.identities);
      const saved = await read(
        root,
        relative,
        false,
        isFlatDocument(target) || target.kind === "source",
        false,
        writeScope?.expectedRoot,
      );
      if (
        saved.document.text !== text ||
        !sameIdentity(saved.info!, temporary!)
      )
        throw changed();
      return saved.document;
    } finally {
      // Do not unlink through replaced ancestors or delete another process's replacement.
      await verifyDirectories(parent.identities);
      let remaining: Stats | undefined;
      try {
        remaining = await lstat(tmp);
      } catch (error) {
        if (!absent(error)) throw error;
      }
      if (remaining && temporary && sameIdentity(remaining, temporary))
        await unlink(tmp);
    }
  };
  return serialize(queueKey, action);
}

async function serialize<T>(key: string, action: () => Promise<T>): Promise<T> {
  const previous = saves.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(action);
  saves.set(key, next);
  try {
    return await next;
  } finally {
    if (saves.get(key) === next) saves.delete(key);
  }
}

/** Stable root identity also serializes operations while the flat source directory is absent. */
async function flatOperation<T>(
  root: string,
  action: () => Promise<T>,
): Promise<T> {
  const guard = await directories(root, "");
  const info = guard.identities.at(-1)!.info;
  return serialize(`${info.dev}:${info.ino}`, async () => {
    await verifyDirectories(guard.identities);
    return action();
  });
}

async function createFlatDirectories(
  root: string,
  kind: FlatDocumentKind,
  initial: DirectoryIdentity[],
  beforeMkdir?: () => void,
) {
  await verifyDirectories(initial);
  for (const relative of [".goga", flatDirectory(kind)]) {
    const guard = await directories(root, relative, true);
    if (!guard.missing) continue;
    await verifyDirectories(guard.identities);
    beforeMkdir?.();
    try {
      await mkdir(path.join(root, relative));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    // Never recurse through an unchecked newly created/external ancestor.
    await verifyDirectories(guard.identities);
    await directories(root, relative);
  }
}

async function flatEntries(
  root: string,
  kind: FlatDocumentKind,
  stagingName?: string,
): Promise<string[]> {
  const guard = await directories(root, flatDirectory(kind), true);
  if (guard.missing) {
    await verifyDirectories(guard.identities);
    return [];
  }
  const names: string[] = [];
  const directory = await opendir(path.join(root, flatDirectory(kind)), {
    bufferSize: 32,
  });
  for await (const entry of directory) {
    // Only the current save's exact generated basename is excluded. Never ignore
    // a pattern: external lookalike files must still count against the limit.
    if (entry.name === stagingName) continue;
    if (names.length >= MAX_ENTRIES)
      throw new Error(tr("host.tooManyKindEntriesLimit2048", { kind: kind }));
    names.push(entry.name);
  }
  await verifyDirectories(guard.identities);
  return names.sort();
}
async function assertFlatSpelling(
  root: string,
  kind: FlatDocumentKind,
  name: string,
  options: { creating?: boolean; stagingName?: string } = {},
) {
  const filename = name + ".yml";
  const entries = await flatEntries(root, kind, options.stagingName);
  const collision = () =>
    new NotEditable(
      tr("host.aKindNameConflictsWithAnExistingNameByCase", { kind: kind }),
    );
  if (
    entries.some(
      (entry) =>
        entry !== filename &&
        projectWorkflowAliasKey(entry) === projectWorkflowAliasKey(filename),
    )
  )
    throw collision();
  if (!entries.includes(filename)) {
    if (options.creating && entries.length >= MAX_ENTRIES)
      throw new Error(tr("host.tooManyKindEntriesLimit2048", { kind: kind }));
    // Filesystem case-folding may differ from Unicode comparison above.
    // Never address an existing leaf via another spelling.
    try {
      await lstat(path.join(root, flatDirectory(kind), filename));
    } catch (error) {
      if (absent(error)) return;
      throw error;
    }
    throw collision();
  }
}

export function listProjectWorkflows(root: string): Promise<ProjectWorkflow[]> {
  return listFlatDocuments(root, "workflow");
}
export function listProjectPipelines(root: string): Promise<ProjectPipeline[]> {
  return listFlatDocuments(root, "pipeline");
}
export function listProjectProfiles(root: string): Promise<ProjectProfile[]> {
  return listFlatDocuments(root, "profile");
}
async function listFlatDocuments(
  root: string,
  kind: FlatDocumentKind,
): Promise<ProjectWorkflow[]> {
  return flatOperation(root, async () => {
    const guard = await directories(root, flatDirectory(kind), true);
    const names = await flatEntries(root, kind);
    const aliases = new Map<string, number>();
    for (const name of names)
      aliases.set(
        projectWorkflowAliasKey(name),
        (aliases.get(projectWorkflowAliasKey(name)) ?? 0) + 1,
      );
    const result: ProjectWorkflow[] = [];
    for (const filename of names) {
      const name = filename.endsWith(".yml") ? filename.slice(0, -4) : filename;
      const relative = `${flatDirectory(kind)}/${filename}`;
      let reason: string | undefined;
      try {
        if (!filename.endsWith(".yml"))
          throw new NotEditable(tr("host.onlyYmlFilesAreSupported"));
        if (
          !(kind === "profile"
            ? isPersonalProfileName(name)
            : isProjectWorkflowName(name))
        )
          throw new NotEditable(tr("host.invalidKindName", { kind: kind }));
        if (aliases.get(projectWorkflowAliasKey(filename))! > 1)
          throw new NotEditable(tr("host.namesConflictByCaseOrUnicodeNormalization"));
        await read(root, relative, false, true);
      } catch (error) {
        if (!(error instanceof NotEditable)) throw error;
        reason = error.message;
      }
      result.push({
        name,
        path: relative,
        editable: !reason,
        ...(reason ? { reason } : {}),
      });
    }
    await verifyDirectories(guard.identities);
    return result;
  });
}

export async function listProjectTools(root: string): Promise<ProjectTool[]> {
  const catalog = await directories(root, ".goga/tools", true);
  if (catalog.missing) {
    await verifyDirectories(catalog.identities);
    return [];
  }
  let count = 0;
  const list = async (relative: string) => {
    const guard = await directories(root, relative);
    const names: string[] = [];
    const directory = await opendir(path.join(root, relative), {
      bufferSize: 32,
    });
    for await (const entry of directory) {
      if (++count > MAX_ENTRIES)
        throw new Error(
          tr("host.toolDirectoryExceedsTheLimitOf2048Entries"),
        );
      names.push(entry.name);
    }
    await verifyDirectories(guard.identities);
    return names.sort();
  };
  const result: ProjectTool[] = [];
  for (const name of await list(".goga/tools")) {
    if (!isProjectToolName(name)) continue;
    const base = `.goga/tools/${name}`;
    const info = await lstat(path.join(root, base));
    if (info.isSymbolicLink())
      throw new Error(
        tr("host.symbolicLinksInTheToolDirectoryAreNotAllowed"),
      );
    if (!info.isDirectory()) continue;
    const entries: ProjectToolEntry[] = [];
    const walk = async (relative: string, depth: number): Promise<void> => {
      if (depth > MAX_DEPTH)
        throw new Error(tr("host.toolDirectoryExceedsTheMaximumDepthOf16"));
      for (const item of await list(relative ? `${base}/${relative}` : base)) {
        const entryPath = relative ? `${relative}/${item}` : item;
        const itemRelative = `${base}/${entryPath}`;
        const info = await lstat(path.join(root, itemRelative));
        if (!isProjectToolPath(entryPath)) {
          entries.push({
            path: entryPath,
            kind: info.isDirectory() ? "directory" : "file",
            editable: false,
            reason: tr("host.invalidNameOrPath"),
          });
        } else if (info.isDirectory()) {
          entries.push({ path: entryPath, kind: "directory", editable: false });
          await walk(entryPath, depth + 1);
        } else {
          let reason: string | undefined;
          try {
            editable(info);
            if (!yamlName.test(item))
              throw new NotEditable(tr("host.onlyYamlAndYmlFilesCanBeEdited"));
            await read(root, itemRelative, false);
          } catch (error) {
            if (!(error instanceof NotEditable)) throw error;
            reason = error.message;
          }
          entries.push({
            path: entryPath,
            kind: "file",
            editable: !reason,
            ...(reason ? { reason } : {}),
          });
        }
      }
    };
    await walk("", 0);
    result.push({ name, entries });
  }
  await verifyDirectories(catalog.identities);
  return result;
}

/** Host-only captured capability; never sent across IPC. */
export interface GuardedDocumentDeletion {
  relativePath: string;
  version: string;
  perform: (trash: TrashItem) => Promise<DeletionResult>;
}
const notTrashed = (): DeletionResult => ({
  status: "not-trashed",
  message:
    tr("host.theFileWasNotMovedToTrashItMayHave"),
});
const uncertainTrash = (): DeletionResult => ({
  status: "uncertain",
  message:
    tr("host.theMoveToTrashCouldNotBeConfirmedTheSource"),
});

/** Check the exact spelling and Unicode/case aliases of every component under the trusted root. */
async function assertSourceSpelling(
  root: string,
  relative: string,
  newSibling?: string,
  temporarySibling?: string,
) {
  let cursor = root;
  for (const part of relative.split("/")) {
    const names: string[] = [];
    const directory = await opendir(cursor, { bufferSize: 32 });
    for await (const entry of directory) {
      if (
        entry.name === temporarySibling &&
        cursor === path.join(root, path.dirname(relative))
      )
        continue;
      if (names.length >= MAX_ENTRIES) throw changed();
      names.push(entry.name);
    }
    if (
      !names.includes(part) ||
      names.some(
        (n) =>
          n !== part &&
          projectWorkflowAliasKey(n) === projectWorkflowAliasKey(part),
      )
    )
      throw changed();
    if (
      newSibling !== undefined &&
      cursor === path.join(root, path.dirname(relative)) &&
      names.some(
        (name) =>
          projectWorkflowAliasKey(name) === projectWorkflowAliasKey(newSibling),
      )
    )
      throw Error(tr("host.aFileOrFolderWithThisNameAlreadyExists"));
    cursor = path.join(cursor, part);
  }
}

/**
 * Keep the inode, bytes and mode. link is an exclusive publication (even if a
 * destination races the last check). Node has no dirfd/conditional unlink; the
 * source and both ancestor chains are rechecked before retiring the old name.
 */
export async function renameProjectDocument(
  root: string,
  target: ProjectDocumentTarget,
  newName: string,
  expectedVersion: string,
  guard?: () => Promise<void>,
): Promise<ProjectDocument> {
  const dest = renamedProjectDocumentTarget(target, newName);
  const relative = relativePath(target),
    next = relativePath(dest);
  const file = path.join(root, relative),
    destination = path.join(root, next);
  const conflict = () =>
    Error(
      tr("host.theFileChangedAfterOpeningReloadItFromDiskBefore"),
    );
  const uncertain = () =>
    Error(
      tr("host.couldNotVerifyTheRenameCheckBothNamesInThe"),
    );
  if (!/^[0-9a-f]{64}$/.test(expectedVersion)) throw conflict();

  // Match the mutex used by save and deletion (flat sources serialize on root).
  const queued = await directories(
    root,
    isFlatDocument(target) ? "" : path.dirname(relative),
  );
  const { dev, ino } = queued.identities.at(-1)!.info;
  return serialize(`${dev}:${ino}`, async () => {
    await verifyDirectories(queued.identities);
    const parents = (await directories(root, path.dirname(relative)))
      .identities;
    const assertNames = async () => {
      await verifyDirectories(parents);
      await assertSourceSpelling(root, relative, path.basename(next));
      await verifyDirectories(parents);
    };
    await assertNames();
    const initial = await read(root, relative, false, isFlatDocument(target));
    if (initial.document.version !== expectedVersion || !initial.info)
      throw conflict();
    const original = initial.info;
    await guard?.();
    await assertNames();
    const current = await lstat(file);
    if (!sameFile(original, current)) throw conflict();
    try {
      await link(file, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw Error(tr("host.aFileOrFolderWithThisNameAlreadyExists"));
      throw error;
    }
    // ctime/nlink necessarily change after linking, not contents or mtime.
    const linkedFile = (s: Stats) =>
      sameIdentity(s, original) &&
      s.mode === original.mode &&
      s.mtimeMs === original.mtimeMs &&
      s.size === original.size &&
      s.nlink === 2;
    let removed = false;
    try {
      await guard?.();
      await verifyDirectories(parents);
      await assertSourceSpelling(root, next, undefined, path.basename(file));
      await verifyDirectories(parents);
      const linked = await lstat(destination);
      if (!linkedFile(linked) || !sameFile(linked, await lstat(file)))
        throw conflict();
      await unlink(file);
      removed = true;
      await guard?.();
      await verifyDirectories(parents);
      try {
        await lstat(file);
        throw uncertain();
      } catch (error) {
        if (!absent(error)) throw error;
      }
      const saved = await read(root, next, false, isFlatDocument(target));
      if (
        !saved.info ||
        !sameIdentity(original, saved.info) ||
        saved.document.text !== initial.document.text
      )
        throw uncertain();
      return saved.document;
    } catch (error) {
      if (!removed) {
        // Undo only our link if the original still names the same regular inode.
        // If an external writer took either name, keep all data for inspection.
        let undone = false;
        try {
          await verifyDirectories(parents);
          const src = await lstat(file),
            dst = await lstat(destination);
          if (
            sameIdentity(original, src) &&
            sameFile(src, dst) &&
            src.nlink === 2
          ) {
            await unlink(destination);
            undone = true;
          }
        } catch {
          /* cannot prove rollback */
        }
        if (undone) throw error;
      }
      throw uncertain();
    }
  });
}

/** No directory creation, no parsing or renderer exposure of hidden contents. */
export async function prepareSourceDeletion(
  root: string,
  target: SourceDocumentTarget,
  expectedVersion?: string,
): Promise<GuardedDocumentDeletion> {
  if (target.kind === "config" || target.kind === "dockerfile")
    throw new Error(tr("host.configurationCannotBeDeleted"));
  const relative = relativePath(target);
  const queued = await directories(
    root,
    isFlatDocument(target) ? "" : path.dirname(relative),
  );
  const info = queued.identities.at(-1)!.info,
    key = `${info.dev}:${info.ino}`;
  return serialize(key, async () => {
    await verifyDirectories(queued.identities);
    // Flat sources queue on the root; validate the full parent chain before
    // spelling checks enumerate any source directory (never follow existing links).
    const parent = await directories(root, path.dirname(relative));
    await verifyDirectories(parent.identities);
    await assertSourceSpelling(root, relative);
    const initial = await read(
      root,
      relative,
      false,
      isFlatDocument(target) || target.kind === "source",
    );
    await verifyDirectories(parent.identities);
    if (
      expectedVersion !== undefined &&
      initial.document.version !== expectedVersion
    )
      throw changed();
    await assertSourceSpelling(root, relative);
    await verifyDirectories(initial.directories);
    return {
      relativePath: relative,
      version: initial.document.version,
      perform: (trash) =>
        serialize(key, async () => {
          try {
            await verifyDirectories(queued.identities);
            await verifyDirectories(initial.directories);
            await assertSourceSpelling(root, relative);
            const current = await read(
              root,
              relative,
              false,
              isFlatDocument(target),
            );
            if (current.document.version !== initial.document.version)
              throw changed();
            await assertSourceSpelling(root, relative);
            await verifyDirectories(initial.directories);
            const leaf = await lstat(path.join(root, relative));
            if (!sameFile(leaf, current.info!) || leaf.isSymbolicLink())
              throw changed();
          } catch {
            return notTrashed();
          }
          // Electron's path-based OS trash API has no portable compare-and-swap.
          // This final check narrows, but cannot remove, hostile external TOCTOU races.
          let resolved = false;
          try {
            await trash(path.join(root, relative));
            resolved = true;
          } catch {
            /* inspect, never infer rollback */
          }
          try {
            await verifyDirectories(initial.directories);
            try {
              await lstat(path.join(root, relative));
            } catch (error) {
              if (!absent(error)) throw error;
              // Parent identity is checked again after probing absence.
              await verifyDirectories(initial.directories);
              return resolved ? { status: "trashed" } : uncertainTrash();
            }
            await assertSourceSpelling(root, relative);
            const after = await read(
              root,
              relative,
              false,
              isFlatDocument(target),
            );
            return after.document.version === initial.document.version
              ? notTrashed()
              : uncertainTrash();
          } catch {
            return uncertainTrash();
          }
        }),
    };
  });
}

async function createSourceDirectories(
  root: string,
  relative: string,
  initial: DirectoryIdentity[],
) {
  await verifyDirectories(initial);
  let prefix = "";
  for (const part of relative.split("/").filter((part) => part !== ".")) {
    prefix = prefix ? `${prefix}/${part}` : part;
    const guard = await directories(root, prefix, true);
    if (!guard.missing) continue;
    await verifyDirectories(guard.identities);
    try {
      await mkdir(path.join(root, prefix));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    await verifyDirectories(guard.identities);
    await directories(root, prefix);
  }
}

/** Source editor reuses byte-preserving document safety, without YAML semantics. */
export async function readSourceFile(
  root: string,
  relative: string,
  expectedRoot?: SourceRootIdentity,
): Promise<ProjectDocument> {
  if (!isOverviewPath(relative)) throw Error(tr("host.invalidFilePath"));
  return (await read(root, relative, false, true, false, expectedRoot)).document;
}
/** Interactive Overview only. Other readers (including assistant projections)
 * and all write/version checks keep the document budget. */
export async function readOverviewPreview(
  root: string,
  relative: string,
): Promise<OverviewFile> {
  return withOverviewFile(root, relative, async (handle, actual, parents) => {
    const base = { exists: true, relativePath: relative };
    if (actual.size > OVERVIEW_WHOLE_BYTES) {
      // No body read or hash over the file. Page reads retain binary/UTF-8 checks.
      return { ...base, text: "", version: pageVersion(actual, parents), readOnly: true, paged: { size: actual.size } };
    }
    const bytes = await readWholeBytes(handle, actual.size, OVERVIEW_WHOLE_BYTES);
    return {
      ...base, text: decode(bytes, true), version: version(bytes, actual, parents),
      ...(actual.size > MAX_BYTES ? {readOnly: true as const} : {}),
    };
  });
}

async function withOverviewFile<T>(root: string, relative: string, readFrom:
  (handle: FileHandle, actual: Stats, parents: DirectoryIdentity[]) => Promise<T>): Promise<T> {
  if (!isOverviewPath(relative)) throw Error(tr("host.invalidFilePath"));
  const {identities} = await directories(root, path.dirname(relative));
  const file = path.join(root, relative);
  return withVerifiedFile(file, await lstat(file), identities, Number.MAX_SAFE_INTEGER,
    (handle, actual) => readFrom(handle, actual, identities));
}

// Unlike writable document versions, these snapshots deliberately do not hash the body.
const pageVersion = (info: Stats, parents: DirectoryIdentity[]) => version(Buffer.alloc(0), info, parents);
async function withPage<T>(root: string, relative: string, expected: string, offset: number, signal: AbortSignal | undefined,
  readFrom: (handle: FileHandle, size: number) => Promise<T>) {
  signal?.throwIfAborted();
  overviewOffsetSchema.parse(offset);
  return withOverviewFile(root, relative, async (handle, info, parents) => {
    signal?.throwIfAborted();
    if (info.size <= OVERVIEW_WHOLE_BYTES || offset > info.size || expected !== pageVersion(info, parents)) throw changed();
    const result = await readFrom(handle, info.size);
    signal?.throwIfAborted();
    return result;
  });
}
export function readOverviewPage(root: string, relative: string, expected: string, offset: number, anchor: OverviewPageAnchor, signal?: AbortSignal) {
  return withPage(root, relative, expected, offset, signal, (handle, size) =>
    readTextPage(handle, size, offset, overviewPageAnchorSchema.parse(anchor), bytes => decode(bytes, true), signal));
}
export function searchOverviewFile(root: string, relative: string, expected: string, query: string, from: number, direction: OverviewSearchDirection, signal?: AbortSignal) {
  return withPage(root, relative, expected, from, signal, (handle, size) =>
    findText(handle, size, overviewSearchQuerySchema.parse(query), from, overviewSearchDirectionSchema.parse(direction), signal));
}
/** Host-only preview of a removed path: only the bound root may exist. Links,
 * nonregular nodes and unsafe byte streams still fail as for ordinary reads. */
export async function readOptionalSourceFile(
  root: string,
  relative: string,
  expectedRoot: SourceRootIdentity,
) {
  if (!isOverviewPath(relative)) throw Error(tr("host.invalidFilePath"));
  const { document, info } = await read(root, relative, true, true, true, expectedRoot);
  return { ...document, executable: !!info && (info.mode & 0o100) !== 0 };
}
export function saveSourceFile(
  root: string,
  relative: string,
  text: string,
  version: string,
  guard?: () => Promise<void>,
  existingScope?: SourceWriteGuard,
) {
  return saveSourceDocument(
    root,
    { kind: "source", path: relative },
    text,
    version,
    guard,
    existingScope,
  );
}
export {
  directories as sourceDirectories,
  verifyDirectories as verifySourceDirectories,
};
