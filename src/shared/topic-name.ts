// A branch is the user's value. Its Goga history slug is a separate identifier.
export const normalizeTopicNameInput = (value: string): string =>
  value.replace(/\s/g, "-");

export const normalizeTopicBranch = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^\x00-\x7f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

export function topicNameError(name: string, maxLength = 256) {
  if (!name) return "host.enterABranchName";
  if (name.length > maxLength) return "topics.topicNameTooLong";
  // Immediate feedback only. Git still validates the ref and the host checks
  // for collisions in the actual repository when the user submits.
  if (
    name === "HEAD" ||
    name.startsWith("-") ||
    name.endsWith(".") ||
    name.includes("..") ||
    name.includes("@{") ||
    /[\s\x00-\x1f\x7f~^:?*\[\\]/u.test(name) ||
    name
      .split("/")
      .some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))
  )
    return "topics.invalidBranchSyntax";
  const slug = normalizeTopicBranch(name);
  if (!slug) return "host.aTopicNameMustContainLatinLettersOrDigits";
  if (slug.length > 180) return "topics.topicNameTooLong";
  return null;
}
