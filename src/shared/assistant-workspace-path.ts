import { isOverviewPath } from "./project-overview";

const excludedDirectories = new Set([
  ".aws", ".cache", ".claude", ".codex", ".gnupg", ".idea", ".kube", ".m2",
  ".next", ".npm", ".nuxt", ".ssh", ".terraform", ".venv", "__pycache__",
  "build", "coverage", "dist", "node_modules", "target", "vendor",
]);
const excludedNames =
  /^(?:\.env(?:[._-]|$)|\.npmrc$|\.yarnrc(?:\.ya?ml)?$|\.gitconfig$|\.pypirc$|\.netrc$|\.htpasswd$|\.git-credentials$|credentials(?:[._-]|$)|secrets?(?:[._-]|$)|id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-]|$))|\.(?:key|pem|p12|pfx|keystore|jks)$/i;
const protectedProjectEntries = new Set(["profiles", "desktop", "config.yml", "config.yaml"]);

function lexicalWorkspacePath(value: unknown, allowRoot: boolean): value is string {
  if (!isOverviewPath(value, allowRoot) || value.length > 512 ||
      /[\p{Cs}\uFFFD\u202a-\u202e\u2066-\u2069]/u.test(value)) return false;
  const parts = value.toLowerCase().split("/");
  return parts.every((part, i) => !excludedDirectories.has(part) && !excludedNames.test(part) &&
    !(i > 0 && parts[i - 1] === ".goga" && protectedProjectEntries.has(part)));
}

/** Lexical admission only. Main still owns content protection and scope checks. */
export function isAssistantWorkspaceLocatorPath(value: unknown, allowRoot = false): value is string {
  if (!lexicalWorkspacePath(value, allowRoot)) return false;
  const normalized = value.normalize("NFKC");
  return normalized === value || lexicalWorkspacePath(normalized, allowRoot);
}
