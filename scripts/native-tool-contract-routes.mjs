import assert from "node:assert/strict";
import { execFileSync,spawnSync } from "node:child_process";

// Every selectable model configuration in the Apple Silicon desktop build.
// Cursor has no connection mode; do not substitute a different agent to cover it.
export const openCodeRoutes = Object.freeze(["chatgpt","codex-api","codex-local","codex-custom","qwen-api","qwen-local","opencode-api","opencode-local"]);
export const claudeRoutes = Object.freeze(["claude-account","claude-custom","claude-api","claude-local"]);

// The CodeDirectory seals the signed bundle's executable and resource table.
export function signedCandidateIdentity(app) {
  execFileSync("/usr/bin/codesign",["--verify","--deep","--strict",app],{stdio:"pipe"});
  const check=spawnSync("/usr/bin/codesign",["--display","--verbose=4",app],{encoding:"utf8"});
  assert.equal(check.status,0,"Cannot inspect candidate signature");
  const hash=/^CandidateCDHashFull sha256=([a-f0-9]{64})$/m.exec(check.stderr)?.[1];
  assert.ok(hash,"Missing SHA-256 candidate code directory");
  return hash;
}
