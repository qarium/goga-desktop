import { useEffect, useId, useRef, useState } from "react";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Trash2,
} from "lucide-react";
import type {
  AssistantAPI,
  AssistantSkillExclusions,
  AssistantSkillFolder,
} from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { LoadingState } from "../LoadingBoundary";
import { TopicModal } from "../TopicsCommon";
import { useLocale } from "../useLocale";
import "./AssistantSkills.css";

function useSkillFolders(api: AssistantAPI) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    folders?: AssistantSkillFolder[];
    failed?: boolean;
  }>({});
  useEffect(() => {
    let current = true;
    setState({});
    api.assistantSkillFolders!().then(
      (folders) => {
        if (current) setState({ folders });
      },
      () => {
        if (current) setState({ failed: true });
      },
    );
    return () => {
      current = false;
    };
  }, [api, attempt]);
  return { ...state, retry: () => setAttempt((n) => n + 1) };
}

type Selection = {
  value: AssistantSkillExclusions;
  set: (v: AssistantSkillExclusions) => void;
  busy: boolean;
};

function SkillFolderRow({
  folder,
  selection,
  remove,
}: {
  folder: AssistantSkillFolder;
  selection?: Selection;
  remove?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const id = useId(),
    check = useRef<HTMLInputElement>(null);
  const excluded = selection?.value[folder.id];
  const hidden = new Set(excluded || []);
  const selected = folder.skills.reduce(
    (n, s) => n + Number(excluded !== false && !hidden.has(s.name)),
    0,
  );
  const size = folder.skills.length;
  const mixed = size
    ? selected > 0 && selected < size
    : excluded !== false && hidden.size > 0;
  const all = excluded !== false && (size ? selected === size : !hidden.size);
  useEffect(() => {
    if (check.current) check.current.indeterminate = mixed;
  }, [mixed]);
  function set(next: string[] | false) {
    if (!selection) return;
    const result = { ...selection.value };
    if (next === false || next.length) result[folder.id] = next;
    else delete result[folder.id];
    selection.set(result);
  }
  return (
    <li className="assistant-skill-row">
      <div className="assistant-skill-toolbar">
        {selection && (
          <input
            type="checkbox"
            ref={check}
            aria-label={folder.name}
            checked={all}
            disabled={selection.busy}
            onChange={(e) => set(e.target.checked ? [] : false)}
          />
        )}
        <button
          type="button"
          className="assistant-skill-summary"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((o) => !o)}
        >
          {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          {!selection && <Folder size={17} />}
          <span>
            <strong>{folder.name}</strong>
            <small>{folder.path}</small>
          </span>
        </button>
        <span className="assistant-skill-count">
          {folder.unavailable
            ? t("assistant.skillFolderUnavailable")
            : selection
              ? `${selected} / ${size}`
              : t("assistant.skillPreviewCount", { count: size })}
        </span>
        {remove && (
          <button
            type="button"
            className="assistant-skill-remove"
            aria-label={t("assistant.skillDisconnectFolder", {
              name: folder.name,
            })}
            title={t("assistant.skillDisconnect")}
            onClick={remove}
          >
            <Trash2 size={16} />
          </button>
        )}
      </div>
      <div id={id} hidden={!open}>
        {!folder.unavailable && !size && (
          <p className="hint">{t("assistant.skillFolderEmpty")}</p>
        )}
        {!!size && (
          <ul className="assistant-skill-entries">
            {folder.skills.map((skill) => (
              <li key={skill.name}>
                {selection ? (
                  <label>
                    <input
                      type="checkbox"
                      checked={excluded !== false && !hidden.has(skill.name)}
                      disabled={selection.busy}
                      onChange={(e) => {
                        // Preserve exclusions for temporarily absent skills (for instance on another Git branch).
                        const next =
                          excluded === false
                            ? new Set(folder.skills.map((s) => s.name))
                            : new Set(hidden);
                        if (e.target.checked) next.delete(skill.name);
                        else next.add(skill.name);
                        set([...next]);
                      }}
                    />
                    <span>{skill.name}</span>
                  </label>
                ) : (
                  <>
                    <FileText size={14} />
                    {skill.name}
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </li>
  );
}

function FolderList({
  catalog,
  selection,
  onRemove,
}: {
  catalog: ReturnType<typeof useSkillFolders>;
  selection?: Selection;
  onRemove?: (folder: AssistantSkillFolder) => void;
}) {
  if (catalog.failed)
    return (
      <div className="assistant-skills-error">
        <p role="alert">{t("assistant.skillListError")}</p>
        <button type="button" onClick={catalog.retry}>
          {t("general.retryLoading")}
        </button>
      </div>
    );
  if (!catalog.folders)
    return <LoadingState label={t("assistant.skillFolders")} />;
  if (!catalog.folders.length)
    return <p className="hint">{t("assistant.skillFoldersEmpty")}</p>;
  return (
    <ul className="assistant-skill-list">
      {catalog.folders.map((folder) => (
        <SkillFolderRow
          key={folder.id}
          folder={folder}
          selection={selection}
          remove={onRemove && (() => onRemove(folder))}
        />
      ))}
    </ul>
  );
}

export function ConnectionSkills({
  api,
  value,
  set,
  busy,
}: { api: AssistantAPI } & Selection) {
  useLocale();
  const catalog = useSkillFolders(api);
  return (
    <section className="assistant-skill-section">
      <h4>
        <BookOpen size={16} />
        {t("assistant.settingsSkills")}
      </h4>
      <p className="hint">{t("assistant.skillConnectionHint")}</p>
      <FolderList catalog={catalog} selection={{ value, set, busy }} />
    </section>
  );
}

export function SkillLibrary({
  api,
  onDetached,
  onConnections,
}: {
  api: AssistantAPI;
  onDetached: (id: string) => void;
  onConnections: () => void;
}) {
  useLocale();
  const catalog = useSkillFolders(api);
  const [modal, setModal] = useState<"add" | AssistantSkillFolder>();
  const [picked, setPicked] = useState<AssistantSkillFolder | null>(null),
    [name, setName] = useState("");
  const [error, setError] = useState<"pick" | "add" | "remove">(),
    [busy, setBusy] = useState(false);
  const folderPathId = useId(),
    folderLabelId = useId(),
    validationId = useId();
  const active = useRef(false),
    lock = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  function reset() {
    setModal(undefined);
    setPicked(null);
    setName("");
    setError(undefined);
  }
  async function perform(
    kind: NonNullable<typeof error>,
    run: () => Promise<void>,
  ) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await run();
    } catch {
      if (active.current) setError(kind);
    } finally {
      lock.current = false;
      if (active.current) setBusy(false);
    }
  }
  async function pick() {
    const next = await api.assistantPickSkillFolder!();
    if (next && active.current) {
      setPicked(next);
      setName((current) =>
        picked && current !== picked.name ? current : next.name,
      );
    }
  }
  const folders = catalog.folders ?? [];
  const invalid =
    picked &&
    (folders.some((f) => f.path === picked.path)
      ? t("assistant.skillFolderDuplicate")
      : picked.unavailable
        ? t("assistant.skillFolderUnavailable")
        : !picked.skills.length
          ? t("assistant.skillFolderEmpty")
          : folders.some(
                (f) =>
                  f.name.toLocaleLowerCase() ===
                  name.trim().toLocaleLowerCase(),
              )
            ? t("assistant.skillFolderNameTaken")
            : "");
  const attach = async () => {
    if (!picked || invalid || !name.trim()) return;
    await api.assistantAddSkillFolder!(picked.id, name.trim());
    if (active.current) {
      reset();
      catalog.retry();
    }
  };
  const detach = async () => {
    if (!modal || modal === "add") return;
    await api.assistantRemoveSkillFolder!(modal.id);
    onDetached(modal.id);
    if (active.current) {
      reset();
      catalog.retry();
    }
  };
  const errorLabel =
    error &&
    t(
      error === "add"
        ? "assistant.skillAttachError"
        : error === "pick"
          ? "assistant.skillPickError"
          : "assistant.skillRemoveError",
    );
  return (
    <>
      <header className="assistant-page-header">
        <div>
          <h3>{t("assistant.skillFolders")}</h3>
          <p>{t("assistant.skillFoldersHint")}</p>
        </div>
        <button
          type="button"
          className="primary"
          onClick={() => setModal("add")}
          disabled={!catalog.folders}
        >
          <FolderPlus size={16} />
          {t("assistant.skillAddFolder")}
        </button>
      </header>
      <FolderList catalog={catalog} onRemove={setModal} />
      <div className="assistant-skill-foot">
        <small>{t("assistant.skillManageHint")}</small>
        <button type="button" onClick={onConnections}>
          {t("assistant.skillConfiguredIn")}
        </button>
      </div>
      {modal === "add" && (
        <TopicModal
          title={t("assistant.skillAddFolderTitle")}
          className="assistant-skill-add-dialog"
          busy={busy}
          onClose={reset}
        >
          <form
            className="assistant-skill-dialog-form"
            onSubmit={(e) => {
              e.preventDefault();
              void perform("add", attach);
            }}
          >
            <div className="assistant-skill-form-field">
              <span className="assistant-skill-field-label" id={folderLabelId}>
                {t("assistant.skillFolderPath")}
              </span>
              <button
                type="button"
                className="assistant-skill-folder-picker"
                autoFocus
                aria-label={t(
                  picked
                    ? "assistant.skillReplaceFolder"
                    : "assistant.skillChooseFolder",
                )}
                aria-describedby={picked ? folderPathId : folderLabelId}
                disabled={busy}
                onClick={() => void perform("pick", pick)}
              >
                <FolderOpen size={17} aria-hidden="true" />
                {picked ? (
                  <>
                    <span className="assistant-skill-picked-location">
                      <bdi className="assistant-skill-picked-name">
                        {picked.name}
                      </bdi>
                      <span
                        className="assistant-skill-folder-path"
                        id={folderPathId}
                        title={picked.path}
                      >
                        <bdi>{picked.path}</bdi>
                      </span>
                    </span>
                    <span className="assistant-skill-picker-action">
                      {t("assistant.skillChange")}
                    </span>
                  </>
                ) : (
                  <>
                    <span>{t("assistant.skillChooseFolder")}</span>
                    <ChevronRight size={15} aria-hidden="true" />
                  </>
                )}
              </button>
              {picked && !picked.unavailable && picked.skills.length > 0 && (
                <small role="status">
                  {t("assistant.skillPreviewCount", {
                    count: picked.skills.length,
                  })}
                </small>
              )}
            </div>
            {picked && (
              <label className="assistant-skill-form-field">
                <span className="assistant-skill-field-label">
                  {t("assistant.skillFolderName")}
                </span>
                <input
                  value={name}
                  maxLength={96}
                  disabled={busy}
                  aria-invalid={
                    invalid === t("assistant.skillFolderNameTaken") || undefined
                  }
                  aria-describedby={
                    invalid === t("assistant.skillFolderNameTaken")
                      ? validationId
                      : undefined
                  }
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
            )}
            {invalid && (
              <p id={validationId} className="error" role="alert">
                {invalid}
              </p>
            )}
            {error && (
              <p className="error" role="alert">
                {errorLabel}
              </p>
            )}
            <footer className="assistant-skill-add-actions">
              <button type="button" disabled={busy} onClick={reset}>
                {t("assistant.cancel")}
              </button>
              <button
                className="primary"
                disabled={busy || !picked || !name.trim() || !!invalid}
              >
                {t("assistant.skillAttach")}
              </button>
            </footer>
          </form>
        </TopicModal>
      )}
      {modal && modal !== "add" && (
        <TopicModal
          title={t("assistant.skillDisconnectTitle", { name: modal.name })}
          busy={busy}
          onClose={reset}
        >
          <p>{t("assistant.skillDisconnectHint")}</p>
          {error && <p role="alert">{errorLabel}</p>}
          <footer>
            <button type="button" disabled={busy} onClick={reset}>
              {t("assistant.cancel")}
            </button>
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => void perform("remove", detach)}
            >
              {t("assistant.skillDisconnect")}
            </button>
          </footer>
        </TopicModal>
      )}
    </>
  );
}
