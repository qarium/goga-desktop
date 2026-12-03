/** The only supported structural proposal for a masked profile. Existing
 * entries, values, secrets, lists and aliases cannot be edit targets. */
export type AssistantProfilePatch = {
  op: "add-flag";
  parent: string[];
  key: string;
  value: boolean;
};
export function isProfilePatchSegment(name: unknown): name is string {
  return (
    typeof name === "string" &&
    /^[a-z][a-z0-9_-]{0,62}$/i.test(name) &&
    !/^(?:prototype|constructor|true|false|null|yes|no|on|off|env|vars|auth|hooks?|scripts?|commands?|shell|exec|bash|cmd|credentials?)$|(?:secret|credential|password|passwd|token|api.?key|private.?key|authorization|cookie|environment|certificate|bearer|ssh.?key)/i.test(
      name,
    )
  );
}
export function parseAssistantProfilePatch(
  value: unknown,
): AssistantProfilePatch | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (
    !Object.keys(v).every((k) =>
      ["op", "parent", "key", "value"].includes(k),
    ) ||
    Object.keys(v).length !== 4 ||
    v.op !== "add-flag" ||
    typeof v.value !== "boolean" ||
    !isProfilePatchSegment(v.key) ||
    !Array.isArray(v.parent) ||
    v.parent.length > 5 ||
    !Array.from(v.parent).every(isProfilePatchSegment)
  )
    return null;
  return { op: "add-flag", parent: [...v.parent], key: v.key, value: v.value };
}
