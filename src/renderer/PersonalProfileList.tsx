import { Trash2 } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { isDeletableDocument } from "../shared/document-deletion";
import { t } from "../shared/i18n";
import { HintButton } from "./ActionHint";
import { DocumentDeleteConfirmation } from "./DocumentDeleteConfirmation";
import { useViewActive } from "./RetainedViews";
import type { SettingsDocuments } from "./settings-documents";
import { useLocale } from "./useLocale";

const profileSource = (name: string) =>
  ({ scope: "home", kind: "profile", name }) as const;

function ProfileDeleteButton({ name, store, locked, onDelete }: {
  name: string;
  store: SettingsDocuments;
  locked: boolean;
  onDelete: () => void;
}) {
  useLocale();
  const source = profileSource(name);
  const draft = useSyncExternalStore(store.subscribe, () => store.get(source));
  if (!isDeletableDocument(source)) return null;
  const label = draft.memoryOnly
    ? t("general.deletePersonalProfileDraft", { name })
    : t("general.deletePersonalProfile", { name });
  return (
    <HintButton
      type="button"
      className="personal-profile-delete"
      aria-label={label}
      hint={label}
      disabled={locked || draft.busy || !!draft.deletion}
      onClick={onDelete}
    >
      <Trash2 size={16} aria-hidden />
    </HintButton>
  );
}

export function PersonalProfileList({ store, names, selected, onSelect }: {
  store: SettingsDocuments;
  names: readonly string[];
  selected: string;
  onSelect: (name: string) => void;
}) {
  useLocale();
  const active = useViewActive();
  // Preparing a deletion never selects or reveals the target in the editor.
  const [targetName, setTargetName] = useState("");
  const target = targetName ? profileSource(targetName) : null;
  const draft = useSyncExternalStore(store.subscribe, () => target && store.get(target));
  // Navigation retires a pending preview, never an already confirmed move.
  useEffect(() => {
    if (active && targetName)
      return () => store.cancelDeletion(profileSource(targetName));
  }, [active, store, targetName, selected]);
  return (
    <>
      <div className="item-list">
        <span className="eyebrow">{t("general.personalProfiles")}</span>
        {names.map((name) => (
          <div className="personal-profile-row" key={name}>
            <button
              type="button"
              className={selected === name ? "selected" : ""}
              aria-pressed={selected === name}
              onClick={() => onSelect(name)}
            >
              {name}
            </button>
            <ProfileDeleteButton
              name={name}
              store={store}
              locked={!!draft?.preparing || !!draft?.deletion}
              onDelete={() => {
                setTargetName(name);
                void store.prepareDeletion(profileSource(name));
              }}
            />
            {targetName === name && name !== selected && draft?.error && (
              <p role="alert" className="error">{name}: {draft.error}</p>
            )}
          </div>
        ))}
        <small>{t("general.projectProfilesCannotBeEditedHere")}</small>
      </div>
      {active && target && draft?.deletion && (
        <DocumentDeleteConfirmation
          deletion={draft.deletion}
          dirty={!!draft.document && draft.text !== draft.document.text}
          busy={!!draft.deleting}
          onCancel={() => store.cancelDeletion(target)}
          onConfirm={() => void store.delete(target, draft.deletion!)}
        />
      )}
    </>
  );
}
