import { useSyncExternalStore } from "react";
import {
  parseAssistantProfilePatch,
  type AssistantProfilePatch,
} from "../../shared/assistant-profile-patch";
import type { AssistantDraftRef } from "../../shared/assistant";
import type { ScopeRef } from "../../shared/context";
import { isOverviewPath } from "../../shared/project-overview";
import { scopeKey } from "./compose";

// Session-local registry: only mounted/active editors opt in. Persisted references
// cannot open files, look up paths on disk or decide which project owns a buffer.
type Apply = (
  ref: AssistantDraftRef,
  text: string,
  live: () => boolean,
) => Promise<boolean>;
export type DraftReviewSnapshot = {
  editor: string;
  disk?: string;
  diskMissing?: boolean;
  diskUnavailable?: boolean;
  diskChanged?: boolean;
  /** Local authority captured from a mounted, unmasked, unchanged-on-disk editor only. */
  prepareMerge?: (
    base: string,
    proposal: string,
  ) => Promise<null | ((reviewed: string) => Promise<boolean>)>;
};
type Entry = {
  check: (ref: AssistantDraftRef) => boolean;
  apply: Apply;
  patch?: (
    ref: AssistantDraftRef,
    change: AssistantProfilePatch,
    live: () => boolean,
  ) => Promise<boolean>;
  review?: (
    ref: AssistantDraftRef,
    mounted: () => boolean,
  ) => Promise<DraftReviewSnapshot | null>;
  focus?: (ref: AssistantDraftRef, line: number) => boolean;
};
const open = new Map<string, Set<Entry>>(),
  listeners = new Set<() => void>();
let serial = 0;
const key = (owner: ScopeRef | null, kind: string, path: string) =>
  JSON.stringify([scopeKey(owner), kind, path]);
const notify = () => {
  serial++;
  for (const fn of listeners) fn();
};
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
};
export function useDraftRegistryVersion(): number {
  return useSyncExternalStore(
    subscribe,
    () => serial,
    () => 0,
  );
}
export function registerDraftEditor(
  owner: ScopeRef,
  kind: AssistantDraftRef["kind"],
  path: string,
  entry: Entry,
) {
  if (!isOverviewPath(path)) return () => {};
  const id = key(owner, kind, path),
    entries = open.get(id) ?? new Set();
  entries.add(entry);
  open.set(id, entries);
  notify();
  return () => {
    entries.delete(entry);
    if (!entries.size) open.delete(id);
    notify();
  };
}
function registered(
  owner: ScopeRef | null,
  ref: AssistantDraftRef,
): Entry | undefined {
  if (
    !owner ||
    !ref ||
    !isOverviewPath(ref.path) ||
    !/^(?:missing|[a-f0-9]{64})$/.test(ref.version) ||
    !/^[a-f0-9]{64}$/.test(ref.digest)
  )
    return;
  const entries = open.get(key(owner, ref.kind, ref.path));
  if (entries?.size === 1) return entries.values().next().value;
}
export const canRebindDraft = (
  owner: ScopeRef | null,
  ref: AssistantDraftRef,
): boolean => registered(owner, ref)?.check(ref) ?? false;
export async function rebindDraft(
  owner: ScopeRef | null,
  ref: AssistantDraftRef,
  text: string,
): Promise<boolean> {
  const entry = registered(owner, ref);
  if (
    !entry ||
    ref.mode === "profile-add" ||
    !entry.check(ref) ||
    typeof text !== "string" ||
    text.length > 65536 ||
    text.includes("\0")
  )
    return false;
  return entry.apply(ref, text, () => registered(owner, ref) === entry);
}
export async function applyProfileFlag(
  owner: ScopeRef | null,
  ref: AssistantDraftRef,
  change: AssistantProfilePatch,
): Promise<boolean> {
  const entry = registered(owner, ref),
    patch = parseAssistantProfilePatch(change);
  if (
    !entry?.patch ||
    !entry.check(ref) ||
    ref.mode !== "profile-add" ||
    ref.kind !== "profile" ||
    !patch
  )
    return false;
  return entry.patch(ref, patch, () => registered(owner, ref) === entry);
}
export async function reviewOpenDraft(
  owner: ScopeRef | null,
  ref: AssistantDraftRef,
): Promise<DraftReviewSnapshot | null> {
  const entry = registered(owner, ref);
  if (!entry?.review) return null;
  const mounted = () => registered(owner, ref) === entry;
  const result = await entry.review(ref, mounted);
  return mounted() ? result : null;
}
export function focusReviewedDraft(
  owner: ScopeRef | null,
  ref: AssistantDraftRef,
  line: number,
): boolean {
  return registered(owner, ref)?.focus?.(ref, line) ?? false;
}
export async function draftDigest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(bytes), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");
}
