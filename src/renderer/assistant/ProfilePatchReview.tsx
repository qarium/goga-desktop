import { useState } from "react";
import { t } from "../../shared/i18n";
import type { AssistantDraftRef } from "../../shared/assistant";
import type { ScopeRef } from "../../shared/context";
import {
  parseAssistantProfilePatch,
  type AssistantProfilePatch,
} from "../../shared/assistant-profile-patch";
import {
  applyProfileFlag,
  canRebindDraft,
  useDraftRegistryVersion,
} from "./draft-rebind";
import { scopeKey } from "./compose";

/** Intentionally has no raw document or provider tool capability. */
export function ProfilePatchReview({
  owner,
  draftRef,
  patch,
}: {
  owner: ScopeRef | null;
  draftRef?: AssistantDraftRef;
  patch: AssistantProfilePatch;
}) {
  const next = parseAssistantProfilePatch(patch);
  if (
    !draftRef ||
    draftRef.mode !== "profile-add" ||
    draftRef.kind !== "profile" ||
    !next ||
    !owner
  )
    return null;
  return (
    <Review
      key={JSON.stringify([scopeKey(owner), draftRef, next])}
      owner={owner}
      draftRef={draftRef}
      patch={next}
    />
  );
}
function Review({
  owner,
  draftRef,
  patch,
}: {
  owner: ScopeRef;
  draftRef: AssistantDraftRef;
  patch: AssistantProfilePatch;
}) {
  useDraftRegistryVersion();
  const [state, setState] = useState<"ready" | "pending" | "done" | "stale">(
    "ready",
  );
  const available = canRebindDraft(owner, draftRef);
  return (
    <section
      className="assistant-draft-review"
      aria-label={t("assistantPlaces.profileFlagTitle")}
    >
      <strong>{t("assistantPlaces.profileFlagTitle")}</strong>
      <code>
        {patch.parent.concat(patch.key).join(".")}: {String(patch.value)}
      </code>
      <small>{t("assistantPlaces.profileFlagNote")}</small>
      {state === "done" ? (
        <p role="status">{t("assistantPlaces.profileFlagDone")}</p>
      ) : (
        <>
          {(!available || state === "stale") && (
            <p role="status">{t("assistantPlaces.profileFlagStale")}</p>
          )}
          <button
            type="button"
            disabled={!available || state === "pending"}
            onClick={async () => {
              setState("pending");
              try {
                setState(
                  (await applyProfileFlag(owner, draftRef, patch))
                    ? "done"
                    : "stale",
                );
              } catch {
                setState("stale");
              }
            }}
          >
            {t("assistantPlaces.profileFlagApply")}
          </button>
        </>
      )}
    </section>
  );
}
