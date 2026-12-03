import { t } from "../../shared/i18n";

const paths = {
  messages: "/v1/messages",
  countTokens: "/v1/messages/count_tokens",
} as const;

const reasonKeys = {
  empty: "assistantHost.customClaude.response.empty",
  encoding: "assistantHost.customClaude.response.encoding",
  html: "assistantHost.customClaude.response.html",
  nonStreamingJson: "assistantHost.customClaude.response.nonStreamingJson",
  contentType: "assistantHost.customClaude.response.contentType",
  jsonShape: "assistantHost.customClaude.response.jsonShape",
  wrongStream: "assistantHost.customClaude.response.wrongStream",
  sseFraming: "assistantHost.customClaude.response.sseFraming",
  credential: "assistantHost.customClaude.response.credential",
} as const;

/** Safe evidence only: no provider-controlled string reaches the UI. */
export type ClaudeResponseIssue = {
  kind: keyof typeof reasonKeys;
  route: keyof typeof paths;
  status: number;
};

export function describeClaudeResponseIssue(issue: ClaudeResponseIssue): string {
  const { kind, route, status } = issue;
  if (!Object.hasOwn(reasonKeys, kind) || !Object.hasOwn(paths, route) ||
      !Number.isInteger(status) || status < 100 || status > 599)
    return t("assistantHost.customClaude.media");
  return t("assistantHost.customClaude.response.detail", {
    path: paths[route],
    status,
    reason: t(reasonKeys[kind]),
  });
}
