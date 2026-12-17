import { Folder, LockKeyhole, Pencil, Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { t } from "../shared/i18n";
import type {
  SharedEnvironmentDocument,
  SharedEnvironmentDraft,
  SharedEnvironmentVariable,
} from "../shared/shared-environment";
import { isReservedProjectEnvKey } from "../shared/terminal-environment-policy";
import { HintButton } from "./ActionHint";
import { LoadingBoundary } from "./LoadingBoundary";
import { EnvironmentValueInput } from "./ProjectSettings";
import { useViewActive } from "./RetainedViews";
import { ToolbarActions } from "./ToolbarActions";
import { TopicModal } from "./TopicsCommon";
import { useReadScope } from "./read-request";
import { useLocale } from "./useLocale";
import "./WorkspaceViewToolbar.css";
import "./SharedEnvironmentSettings.css";

type Groups = readonly { id: string; name: string }[];
type Action =
  | { kind: "edit"; variable?: SharedEnvironmentVariable }
  | { kind: "delete"; variable: SharedEnvironmentVariable };

export function SharedEnvironmentSettings({ groups, onSaved }: {
  groups?: Groups;
  onSaved?: () => void;
}) {
  useLocale();
  const active = useViewActive();
  const read = useReadScope("settings");
  const [document, setDocument] = useState<SharedEnvironmentDocument>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [action, setAction] = useState<Action>();

  // Do not refresh the source version under a retained modal or lose its draft.
  const keepOpen = active || !!action;
  useEffect(() => {
    if (!keepOpen) return;
    let alive = true;
    setFailed(false);
    setDocument(undefined);
    read("readSharedEnvironment").then(
      result => { if (alive) setDocument(result); },
      () => { if (alive) setFailed(true); },
    );
    return () => { alive = false; };
  }, [keepOpen, read, attempt]);

  // Missing sidebar data is not a deletion. Only prune IDs we have actually
  // seen disappear from a healthy catalog, never unknown IDs from another profile.
  const [knownGroups, setKnownGroups] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (groups?.some(group => !knownGroups.has(group.id))) {
      setKnownGroups(new Set([...knownGroups, ...groups.map(group => group.id)]));
    }
  }, [groups, knownGroups]);
  const groupNames = new Map(groups?.map(group => [group.id, group.name]));
  const keepGroup = (id: string) => !groups || groupNames.has(id) || !knownGroups.has(id);
  const atLimit = document && document.variables.length >= 256;
  return (
    <LoadingBoundary
      label={t("general.sharedEnvironmentLoading")}
      pending={!document}
      error={failed ? t("general.sharedEnvironmentLoadFailed") : undefined}
      onRetry={() => setAttempt(n => n + 1)}
    >
      {document && (
        <section className="shared-env" aria-label={t("general.environmentVariables")}>
          <div className="shared-env-intro">
            <p className="hint">{t("general.sharedEnvironmentIntro")}</p>
            <button type="button" className="primary" disabled={atLimit}
              onClick={() => setAction({ kind: "edit" })}>
              <Plus size={16} aria-hidden />{t("general.addVariable")}
            </button>
          </div>
          {atLimit && <p className="hint">{t("general.sharedEnvironmentLimit")}</p>}
          {!document.variables.length && <p className="hint">{t("general.sharedEnvironmentEmpty")}</p>}
          {document.variables.map(variable => {
            const edit = t("general.sharedEnvironmentEdit", { name: variable.key });
            const remove = t("general.deleteVariable", { value1: variable.key });
            const scope = variable.groupIds?.filter(keepGroup)
              .map(id => groupNames.get(id) ?? t("general.sharedEnvironmentMissingGroup"))
              .join(", ") || t("general.sharedEnvironmentAll");
            return (
              <div key={variable.id} className="shared-env-row">
                <div className="shared-env-key">
                  <strong title={variable.key}>{variable.key}</strong>
                  <span title={scope}>{scope}</span>
                </div>
                <div className="shared-env-value">
                  {variable.secret
                    ? <><LockKeyhole size={14} aria-label={t("project.hideValue2")} />••••••••</>
                    : variable.value}
                </div>
                <div className="wv-toolbar-actions">
                  <ToolbarActions
                    edit={
                      <HintButton className="wv-toolbar-icon" type="button" hint={edit} aria-label={edit}
                        onClick={() => setAction({ kind: "edit", variable })}>
                        <Pencil aria-hidden />
                      </HintButton>
                    }
                    remove={
                      <HintButton className="wv-toolbar-icon" type="button" hint={remove} aria-label={remove}
                        onClick={() => setAction({ kind: "delete", variable })}>
                        <Trash2 aria-hidden />
                      </HintButton>
                    }
                  />
                </div>
              </div>
            );
          })}
          {action && (
            <VariableDialog action={action} document={document} groups={groups ?? []} keepGroup={keepGroup}
              onClose={() => setAction(undefined)}
              onSave={result => {
                setDocument(result);
                setAction(undefined);
                onSaved?.();
              }}
            />
          )}
        </section>
      )}
    </LoadingBoundary>
  );
}

function VariableDialog({ action, document, groups, keepGroup, onClose, onSave }: {
  action: Action;
  document: SharedEnvironmentDocument;
  groups: Groups;
  keepGroup: (id: string) => boolean;
  onClose: () => void;
  onSave: (result: SharedEnvironmentDocument) => void;
}) {
  useLocale();
  const { variable } = action;
  const deleting = action.kind === "delete";
  const [name, setName] = useState(variable?.key ?? "");
  const [value, setValue] = useState(variable?.secret ? "" : variable?.value ?? "");
  const [secret, setSecret] = useState(variable?.secret ?? false);
  const [selected, setSelected] = useState(variable?.groupIds ?? []);
  const [inputError, setInputError] = useState("");
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const key = name.trim();
  const nameError = !key ? ""
    : !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) ? t("general.sharedEnvironmentInvalidName")
    : isReservedProjectEnvKey(key) ? t("general.sharedEnvironmentReserved")
    : document.variables.some(row => row.key === key && row.id !== variable?.id)
      ? t("general.sharedEnvironmentDuplicate") : "";
  const keepSecret = !!variable?.secret && !value;
  const invalid = !deleting && (!key || !!nameError || !!inputError || (keepSecret && !secret));
  const visibleGroups = new Set(groups.map(group => group.id));
  const unavailable = selected.filter(id => keepGroup(id) && !visibleGroups.has(id));
  function scope(ids?: string[]) {
    const groupIds = ids?.filter(keepGroup);
    return groupIds?.length ? { groupIds } : {};
  }

  async function submit() {
    if (busy || invalid) return;
    const next: SharedEnvironmentDraft[] = [];
    // The host retains unchanged secrets by ID. Neither a mask nor an empty
    // input is a replacement for a saved secret.
    const edited: SharedEnvironmentDraft = {
      ...(variable && { id: variable.id }),
      key, secret, ...scope(selected),
      ...(!keepSecret && { value }),
    };
    for (const row of document.variables) {
      if (row.id === variable?.id) {
        if (!deleting) next.push(edited);
      } else {
        next.push({ id: row.id, key: row.key, secret: row.secret, ...scope(row.groupIds),
          ...(!row.secret && { value: row.value }) });
      }
    }
    if (!variable) next.push(edited);
    setBusy(true);
    setFailed(false);
    let result;
    try {
      result = await window.goga.saveSharedEnvironment(next, document.version);
    } catch {
      setFailed(true);
      setBusy(false);
      return;
    }
    onSave(result);
  }

  const title = deleting ? t("general.sharedEnvironmentDelete", { name: action.variable.key })
    : variable ? t("general.sharedEnvironmentEditTitle") : t("general.addVariable");
  return (
    <TopicModal title={title} className="shared-env-dialog" busy={busy} onClose={onClose}
      closeLabel={t("workspace.close")}>
      <form onSubmit={event => { event.preventDefault(); void submit(); }}>
        {deleting ? <p>{t("general.sharedEnvironmentDeleteHint")}</p> : (
          <fieldset disabled={busy}>
            <div className="shared-env-field">
              <label>{t("general.name")}
                <input value={name} autoFocus autoComplete="off" spellCheck={false}
                  placeholder={t("general.sharedEnvironmentNameExample")}
                  aria-invalid={!!nameError} onChange={e => setName(e.target.value)} />
              </label>
              {nameError && <p className="error" role="alert">{nameError}</p>}
            </div>
            <div className="shared-env-field">
              <label>{t("general.value")}
                <EnvironmentValueInput label={t("general.value")} secret={secret} value={value}
                  placeholder={keepSecret && secret ? "••••••••" : undefined}
                  onInvalid={setInputError}
                  onValue={next => { setValue(next); setInputError(""); }}
                />
              </label>
              {inputError && <p className="error" role="alert">{inputError}</p>}
              {keepSecret && <p className="hint">{secret
                ? t("general.sharedEnvironmentKeepSecret") : t("general.sharedEnvironmentReplaceSecret")}</p>}
              <div className="project-env-controls">
                <label className="check-row">
                  <input className="runtime-switch" type="checkbox" role="switch"
                    checked={secret} aria-checked={secret} onChange={e => setSecret(e.target.checked)} />
                  {t("project.hideValue2")}
                </label>
              </div>
            </div>
            {(groups.length > 0 || unavailable.length > 0) && (
              <div className="shared-env-groups" role="group" aria-label={t("general.sharedEnvironmentGroups")}>
                <strong>{t("general.sharedEnvironmentGroups")}</strong>
                <p className="hint">{t("general.sharedEnvironmentScopeHint")}</p>
                <div className="shared-env-group-list">
                  {unavailable.map(id => (
                    <label key={id}>
                      <input type="checkbox" checked disabled />
                      <Folder size={15} aria-hidden />
                      {t("general.sharedEnvironmentMissingGroup")}
                    </label>
                  ))}
                  {groups.map(({ id, name }) => (
                    <label key={id}>
                      <input type="checkbox" checked={selected.includes(id)}
                        onChange={e => setSelected(e.target.checked
                          ? [...selected, id] : selected.filter(item => item !== id))} />
                      <Folder size={15} aria-hidden />
                      {name}
                    </label>
                  ))}
                </div>
              </div>
            )}
          </fieldset>
        )}
        {failed && <p className="error" role="alert">{t("general.sharedEnvironmentSaveFailed")}</p>}
        <div className="form-actions">
          <button type="button" disabled={busy} onClick={onClose}>{t("general.cancel")}</button>
          <button type="submit" className={deleting ? "danger" : "primary"} disabled={busy || invalid}>
            {deleting ? t("general.delete") : t("general.save")}
          </button>
        </div>
      </form>
    </TopicModal>
  );
}
