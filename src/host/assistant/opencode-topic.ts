import { posix } from "node:path";
import { t } from "../../shared/i18n";
import { scopeRefSchema, type ScopeRef } from "../../shared/context";
import { topicContextRefSchema } from "../../shared/worktrees";
import type { HostService } from "../service";

type TopicHost = Pick<
  HostService,
  "assistantOwner" | "assistantWorkingDirectory"
>;

/** Only the existing HostService may identify a starting directory for OpenCode.
 * Keep the directory identity, not just the pathname: a re-created path is
 * not the context the session was opened in. This binding is not a
 * filesystem permission policy. */
async function bindOpenCodeScope<S extends ScopeRef>(host: TopicHost, scope: S) {
  const owner = await host.assistantOwner(scope);
  const expected = Object.freeze({
    ...(await host.assistantWorkingDirectory(scope, owner)),
  });
  if (
    !owner ||
    !posix.isAbsolute(expected.path) ||
    expected.path === "/" ||
    posix.normalize(expected.path) !== expected.path
  ) {
    throw Error(t("assistantHost.changed"));
  }
  return {
    scope,
    owner,
    workdir: expected,
    async checkOwner() {
      const actual = await host.assistantWorkingDirectory(scope, owner);
      if (
        actual.path !== expected.path ||
        actual.dev !== expected.dev ||
        actual.ino !== expected.ino
      ) {
        throw Error(t("assistantHost.changed"));
      }
    },
  };
}

export async function bindOpenCodeTopic(host: TopicHost, input: unknown) {
  return bindOpenCodeScope(host, Object.freeze(topicContextRefSchema.parse(input)));
}

/** The primary context is explicit. A missing or invalid topic can never
 * fall back to it. The older topic-only runtime keeps its narrower binder. */
export async function bindOpenCodeContext(host: TopicHost, input: unknown) {
  const scope = scopeRefSchema.parse(input);
  return bindOpenCodeScope(host, typeof scope === "string" ? scope : Object.freeze(scope));
}
