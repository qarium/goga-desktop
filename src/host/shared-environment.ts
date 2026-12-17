import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  assertEnvironmentTransport,
  assertEnvironmentValue,
} from "../shared/environment-transport";
import {
  environmentGroupsSchema,
  type SharedEnvironmentDocument,
  type SharedEnvironmentDraft,
} from "../shared/shared-environment";
import { isReservedProjectEnvKey } from "../shared/terminal-environment-policy";
import type { ProjectSettings, ProjectSettingsView } from "../shared/types";
import { t } from "../shared/i18n";

export interface EnvironmentCrypto {
  seal(value: string): string;
  open(sealed: string): string;
}
const invalid = () => Error(t("host.invalidProjectSettings"));
const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const storedRow = z
  .strictObject({
    id: z.uuid(),
    key: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
      .refine((key) => !isReservedProjectEnvKey(key)),
    groupIds: z.array(z.string().min(1).max(256)).max(10000),
    secret: z.boolean(),
    value: z.string().max(65536).optional(),
    sealed: z.string().min(1).optional(),
  })
  .refine((row) =>
    row.secret
      ? row.sealed !== undefined && row.value === undefined
      : row.value !== undefined && row.sealed === undefined,
  );
type StoredRow = z.infer<typeof storedRow>;
export const storedEnvironment = z
  .array(storedRow)
  .max(256)
  .refine(
    (rows) =>
      new Set(rows.map((row) => row.id)).size === rows.length &&
      new Set(rows.map((row) => row.key)).size === rows.length,
  );

export function groupIndex(input: unknown) {
  const parsed = environmentGroupsSchema.safeParse(input);
  if (!parsed.success) throw invalid();
  const groups = new Set<string>();
  const membership = new Map<string, string>();
  for (const group of parsed.data) {
    if (groups.has(group.id)) throw invalid();
    groups.add(group.id);
    for (const id of group.projectIds) {
      if (membership.has(id)) throw invalid();
      membership.set(id, group.id);
    }
  }
  return { groups, membership };
}

export function prepareSharedRows(
  drafts: SharedEnvironmentDraft[],
  previous: StoredRow[],
  groups: Set<string> | undefined,
  crypto?: EnvironmentCrypto,
) {
  const byId = new Map(previous.map((row) => [row.id, row]));
  const rows = drafts.map(({ id, key, value, secret, groupIds = [] }) => {
    const existing = id ? byId.get(id) : undefined;
    if (id && !existing) throw invalid();
    if (
      groupIds.some(
        (group) => !groups?.has(group) && !existing?.groupIds.includes(group),
      )
    )
      throw invalid();
    const base = {
      id: id ?? randomUUID(),
      key,
      secret,
      groupIds: [...new Set(groupIds)],
    };
    if (value === undefined) {
      if (!secret || !existing?.sealed) throw invalid();
      return { ...base, sealed: existing.sealed };
    }
    assertEnvironmentValue(value);
    if (!secret) return { ...base, value };
    if (!crypto) throw invalid();
    return { ...base, sealed: crypto.seal(value) };
  });
  const result = storedEnvironment.safeParse(rows);
  if (!result.success) throw invalid();
  return result.data;
}

function visible({ id, key, secret, value }: StoredRow) {
  return { id, key, secret, ...(!secret && { value }) };
}

// The revision changes for every edit, including scope edits. Dissolving a
// group only prunes references; an open editor may still save its draft.
export function sharedDocument(
  rows: StoredRow[],
  revision: string,
): SharedEnvironmentDocument {
  return {
    version: digest(
      JSON.stringify([revision, rows.map(({ groupIds, ...rest }) => rest)]),
    ),
    variables: rows.map((row) => ({
      ...visible(row),
      ...(row.groupIds.length && { groupIds: row.groupIds }),
    })),
  };
}

export function projectEnvironment(
  rows: StoredRow[],
  group: string | undefined,
) {
  return rows.filter(
    (row) =>
      !row.groupIds.length ||
      (group !== undefined && row.groupIds.includes(group)),
  );
}

function activeIds(value: ProjectSettings, rows: StoredRow[]) {
  return (
    value.sharedRuntime?.filter((id) => rows.some((row) => row.id === id)) ?? []
  );
}

export function projectDocument(
  raw: string,
  local: ProjectSettings,
  rows: StoredRow[],
  mode: "edit" | "effective",
  crypto?: EnvironmentCrypto,
): Omit<ProjectSettingsView, "profiles"> {
  // Include only applicable entries, not unrelated groups or their ordering.
  const version = rows.length
    ? digest(raw + JSON.stringify(rows.map(({ groupIds, ...rest }) => rest)))
    : digest(raw);
  if (!rows.length && !local.sharedRuntime) return { value: local, version };
  const enabled = activeIds(local, rows);
  const { sharedRuntime, ...rest } = local;
  const value = { ...rest, ...(enabled.length && { sharedRuntime: enabled }) };
  const localKeys = new Set(local.env.map((row) => row.key));
  if (mode === "edit") {
    return {
      version,
      value,
      ...(rows.length && {
        sharedEnv: rows.map((row) => ({
          ...visible(row),
          ...(localKeys.has(row.key) && { shadowed: true }),
        })),
      }),
    };
  }
  // Never decrypt out-of-scope or shadowed secrets, including for editor reads.
  const inherited = rows
    .filter((row) => !localKeys.has(row.key))
    .map((row) => {
      const plain = row.secret ? crypto?.open(row.sealed!) : row.value;
      if (plain === undefined) throw invalid();
      return {
        key: row.key,
        value: plain,
        secret: row.secret,
        runtime: enabled.includes(row.id),
      };
    });
  const env = [...local.env, ...inherited];
  assertEnvironmentTransport(env);
  return { version, value: { ...value, env } };
}
