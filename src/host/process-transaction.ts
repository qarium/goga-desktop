// The journal is private to Desktop, never written in a working tree. Catalog reads
// do not create it. A crash before the commit point rolls back only our published
// inodes (and only if their bytes still match); never overwrite an external edit.
import { t } from "../shared/i18n";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  rename,
  unlink,
  stat,
  lstat,
} from "node:fs/promises";
import path from "node:path";
import type { ProcessChange, ProcessTarget } from "../shared/process-group";
import {
  DOCUMENT_SAVE_CONFLICT_PREFIX,
  projectWorkflowAliasKey,
  type ProjectDocument,
} from "../shared/project-documents";
import {
  prepareSourceDeletion,
  readProjectDocument,
  restoreProcessDocument,
  saveProjectDocument,
  validateProjectDocumentText,
} from "./project-documents";
interface Row {
  target: ProcessTarget;
  before: string | null; // null means this transaction created the file
  afterDigest: string;
  prepared?: [number, number];
}
interface Journal {
  id: string;
  owner: [number, number];
  rows: Row[];
}
const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const journalPath = (root: string, state: string) =>
  path.join(state, "process-updates", digest(root) + ".json");
async function persist(file: string, journal: Journal) {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, "." + randomUUID() + ".tmp");
  const f = await open(tmp, "wx", 0o600);
  try {
    await f.writeFile(JSON.stringify(journal));
    await f.sync();
  } finally {
    await f.close();
  }
  try {
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}
const flights = new Map<string, Promise<unknown>>();
async function locked<T>(root: string, action: () => Promise<T>) {
  const prior = flights.get(root);
  const next = (prior ?? Promise.resolve()).catch(() => {}).then(action);
  flights.set(root, next);
  try {
    return await next;
  } finally {
    if (flights.get(root) === next) flights.delete(root);
  }
}
async function recover(root: string, file: string, guard: () => Promise<void>) {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  const j = JSON.parse(raw) as Journal;
  const r = await stat(root);
  if (!Array.isArray(j.rows) || r.dev !== j.owner[0] || r.ino !== j.owner[1])
    throw Error(t("processEngine.workingCopyChanged"));
  for (const row of [...j.rows].reverse()) {
    if (!row.prepared) continue;
    await guard();
    const current = await readProjectDocument(root, row.target);
    if (
      !current.exists ||
      current.text === row.before ||
      digest(current.text) !== row.afterDigest
    )
      continue;
    const s = await lstat(path.join(root, current.relativePath));
    if (s.dev !== row.prepared[0] || s.ino !== row.prepared[1]) continue;
    if (row.before === null) {
      // Remove only our own published creation. Deletion rechecks its captured
      // version, leaf and ancestors; never unlink an external replacement.
      const undo = await prepareSourceDeletion(
        root,
        row.target,
        current.version,
      );
      await guard();
      const result = await undo.perform(unlink);
      if (result.status !== "trashed") throw Error(result.message);
      continue;
    }
    await restoreProcessDocument(
      root,
      row.target,
      row.before,
      current.version,
      guard,
    );
  }
  await unlink(file);
}
export function recoverProcessTransaction(
  root: string,
  state: string,
  guard: () => Promise<void>,
) {
  return locked(root, () => recover(root, journalPath(root, state), guard));
}
async function withTarget<T>(
  target: ProcessTarget,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // A batch can fail because of a switched-away file: identify it by its
    // working-copy-relative name alongside the original diagnostic.
    throw Error(
      `.goga/${target.kind}s/${target.name}.yml: ${reason.replace(DOCUMENT_SAVE_CONFLICT_PREFIX, "")}`,
    );
  }
}
export function applyProcessTransaction(
  root: string,
  state: string,
  changes: ProcessChange[],
  guard: () => Promise<void>,
  afterPublication?: () => void,
) {
  return locked(root, async () => {
    const file = journalPath(root, state);
    await recover(root, file, guard);
    if (!changes.length) throw Error(t("processEngine.noChanges"));
    const identifiers = new Set<string>();
    const rows: Row[] = [];
    for (const change of changes) {
      const { kind, name } = change.target,
        key = kind + "/" + projectWorkflowAliasKey(name);
      if (
        !["pipeline", "workflow", "profile"].includes(kind) ||
        identifiers.has(key)
      )
        throw Error(t("processEngine.invalidChange"));
      identifiers.add(key);
      await guard();
      await withTarget(change.target, async () => {
        const previous = await readProjectDocument(root, change.target);
        if (previous.version !== change.version)
          throw Error(
            DOCUMENT_SAVE_CONFLICT_PREFIX + t("processEngine.sourceChanged"),
          );
        // Validate all new bytes before any file is replaced. Existing clean
        // linked documents participate in the version check but are not rewritten.
        if (!previous.exists || previous.text !== change.text)
          validateProjectDocumentText(change.text, change.target);
        rows.push({
          target: change.target,
          before: previous.exists ? previous.text : null,
          afterDigest: digest(change.text),
        });
      });
    }
    const r = await stat(root);
    const j: Journal = { id: randomUUID(), owner: [r.dev, r.ino], rows };
    await persist(file, j);
    const saved: ProjectDocument[] = [];
    try {
      for (const [i, c] of changes.entries()) {
        const row = rows[i]!;
        const doc = await withTarget(c.target, async () => {
          if (row.before === c.text) {
            const current = await readProjectDocument(root, c.target);
            if (current.version !== c.version)
              throw Error(
                DOCUMENT_SAVE_CONFLICT_PREFIX +
                  t("processEngine.sourceChanged"),
              );
            return current;
          }
          return saveProjectDocument(
            root,
            c.target,
            c.text,
            c.version,
            guard,
            async (dev, ino) => {
              row.prepared = [dev, ino];
              await persist(file, j);
            },
          );
        });
        saved.push(doc);
        if (row.prepared) afterPublication?.();
      }
      // External editors do not share our lock. Recheck earlier publications
      // and clean linked dependencies before acknowledging the whole batch.
      for (const [i, c] of changes.entries()) {
        await guard();
        await withTarget(c.target, async () => {
          if (
            (await readProjectDocument(root, c.target)).version !==
            saved[i]!.version
          )
            throw Error(t("processEngine.sourceChanged"));
        });
      }
      await unlink(file);
      return saved;
    } catch (error) {
      await recover(root, file, guard);
      throw error;
    }
  });
}
