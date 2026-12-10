import { t as msg } from "../shared/i18n";
import type { ScopeRef } from "../shared/context";
import type { HomeSessions } from "./home/session-summary";
import type { OverviewStore } from "./overview/store";
import { documentScopeId } from "./settings-documents";
import type { WorkspaceLeaveFile } from "./workspace-leave";

import { projectWorkflowAliasKey as alias } from "../shared/project-documents";
import type { SessionEntry } from "./home/types";

/** A native permission may address a file outside the current chat. Consult
 * all retained editors by absolute path without reading or publishing text. */
export function externalDraftConflict(
  file: string, roots: ReadonlyMap<string,{scope:ScopeRef;root:string}>,
  dirty: (scope:ScopeRef,relative:string)=>boolean, retained:readonly SessionEntry[],
) {
  const target=alias(file);
  for (const {scope,root} of roots.values()) {
    const base=root.replace(/\/$/,"");
    if (!target.startsWith(alias(base) + "/")) continue;
    const relative=file.split("/").slice(base.split("/").length).join("/");
    if (dirty(scope,relative)) return true;
  }
  // While the owner of a retained draft is being restored, do not infer
  // that a matching filename belongs to a different workspace.
  return retained.some(({dirty:changed,busy,target:doc}) => (changed || busy) &&
    doc.kind === "document" && !roots.has(documentScopeId(
      doc.owner.kind === "primary" ? doc.owner.projectId : doc.owner.ref
    )) && target.endsWith("/" + alias(doc.relativePath)));
}

/** Only project names/paths are shown to the dialog. Text stays in its original
 * retained store; saving never mounts an editor or reconstructs a file path. */
export function getOverviewLeaveFiles(
  sessions: HomeSessions,
  scope: ScopeRef,
): WorkspaceLeaveFile[] {
  return sessions.overviewLeaveFiles(scope);
}

export function overviewLeaveFile(
  store: OverviewStore,
  path: string,
  scope: ScopeRef,
  memory: object,
  attached: () => boolean,
  onReveal: (path: string) => void,
): WorkspaceLeaveFile {
  const current = () => {
    if (
      !attached() ||
      documentScopeId(store.sessionScope()) !== documentScopeId(scope)
    )
      return null;
    const file = store.getSnapshot().files[path];
    return file?.memory === memory ? file : null;
  };
  const requireFile = () => {
    const file = current();
    if (!file)
      throw Error(
        msg("workspace.theFileOrItsWorkspaceHasChangedReturnToThe"),
      );
    if (
      file.text !== file.document.text && file.dirtyOrigin &&
      documentScopeId(file.dirtyOrigin) !== documentScopeId(scope)
    )
      throw Error(
        msg("workspace.theWorkingCopyHasChangedSinceEditingBeganReviewThe"),
      );
    return file;
  };
  const checkSaved = () => {
    const file = requireFile();
    if (file.text !== file.document.text)
      throw Error(
        msg("workspace.newEditsWereMadeWhileSavingTheyRemainInThe"),
      );
  };
  let alreadyOnDisk = false;
  return {
    path,
    readText: () => current()?.text ?? null,
    reveal: () => {
      if (current()) onReveal(path);
    },
    preflight: async () => {
      requireFile();
      alreadyOnDisk = await store.verifyDiskForLeave(path);
      requireFile();
    },
    acceptSavedText: async () => {
      requireFile();
      await store.verifyDiskForLeave(path, true);
      checkSaved();
    },
    save: async () => {
      const file = requireFile();
      if (file.text === file.document.text) return;
      if (alreadyOnDisk) {
        await store.verifyDiskForLeave(path, true);
      } else if (!(await store.save(path, file.text))) {
        throw Error(
          current()?.error ||
            msg("workspace.couldNotSaveTheFileYourEditsRemainInThe"),
        );
      }
      checkSaved();
    },
  };
}
