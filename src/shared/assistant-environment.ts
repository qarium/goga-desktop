/** Custom values never replace the desktop's runtime paths, executable, or routing. */
export function isAssistantEnvironmentName(name: string): boolean {
  return (
    /^[A-Za-z_][A-Za-z0-9_]{0,79}$/.test(name) &&
    !/^(?:__|DYLD_|LD_|NODE_|NPM_|ELECTRON_|GIT_|XDG_|BASH_|ZSH_|CODEX_|QWEN_|CLAUDE_|OPENCODE_|ACP_|MCP_|SSL_|OPENSSL_|CURL_|OPENAI_|ANTHROPIC_)/i.test(
      name,
    ) &&
    !/^(?:PATH|HOME|PWD|OLDPWD|TMP|TEMP|TMPDIR|SHELL|ENV|IFS|CDPATH|CFFIXED_USER_HOME|MODEL_PROVIDER|INITIAL_AGENT_MODE|NO_BROWSER|PYTHONPATH|PYTHONHOME|RUBYOPT|PERL5OPT|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|SHELLOPTS)$/i.test(
      name,
    )
  );
}
// Input alias for the Claude Custom credential only. This must never become
// a general environment variable inherited by the adapter or its children.
export const claudeAuthTokenName = "ANTHROPIC_AUTH_TOKEN";

/** These dedicated credential fields are not configurable environment secrets. */
export const isAssistantApiCredentialName = (name: string) =>
  name === "OPENAI_API_KEY" || name === "ANTHROPIC_API_KEY";

export const isAssistantConnectionVariable = (name: string) =>
  isAssistantApiCredentialName(name) || isAssistantEnvironmentName(name);
