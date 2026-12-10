import webIntent from "./web-intent-patterns.json";
import { hasKnownAssistantCredential, scrub } from "./redaction";

export type AssistantPublicWebTool = "web_search" | "web_fetch";

const search = new RegExp(webIntent.en.search + "|" + webIntent.ru.search, "giu");
const stopSearch = new RegExp(webIntent.en.stopSearch + "|" + webIntent.ru.stopSearch, "iu");
const explicitlyOnline = new RegExp(webIntent.en.explicitlyOnline + "|" + webIntent.ru.explicitlyOnline, "iu");
const explicitlyLocal = new RegExp(webIntent.en.explicitlyLocal + "|" + webIntent.ru.explicitlyLocal, "iu");
const reading = new RegExp(webIntent.en.reading + "|" + webIntent.ru.reading, "iu");
const noWeb = new RegExp(webIntent.en.noWeb + "|" + webIntent.ru.noWeb, "iu");
const privateNames = /(?:^|\.)(?:local|localhost|internal|lan|test|invalid|example|onion|home|corp)$/i;

export function assistantWebUrl(raw: string): string | undefined {
  if (!/^https:\/\//i.test(raw) || /[?#\p{C}\s\\]/u.test(raw) || raw.length > 1800) return;
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash ||
        !/^[a-z0-9.-]+\.[a-z][a-z0-9-]*$/i.test(parsed.hostname) ||
        privateNames.test(parsed.hostname) || hasKnownAssistantCredential(decodeURIComponent(parsed.pathname))) return;
    return parsed.href;
  } catch {
    return;
  }
}

export function displayableWebText(value: string): boolean {
  return !/[\u0000-\u0008\u000b-\u001f\u007f\p{Cf}]/u.test(value) &&
    scrub(value) === value && !hasKnownAssistantCredential(value);
}

const wordCharacter = /[\p{L}\p{M}\p{N}_]/u;
function quotesLiteral(segment: string, text: string): boolean {
  if (!text.trim()) return false;
  for (let i = segment.indexOf(text); i >= 0; i = segment.indexOf(text, i + 1)) {
    if (wordCharacter.test(text[0]) && wordCharacter.test(segment[i - 1] ?? "")) continue;
    if (wordCharacter.test(text.at(-1)!) && wordCharacter.test(segment[i + text.length] ?? "")) continue;
    return true;
  }
  return false;
}

export function assistantWebInputProtected(
  name: AssistantPublicWebTool,
  argument: string,
  protect: (s: string) => string | undefined,
): boolean {
  if (protect(argument) !== argument) return false;
  try {
    if (name === "web_fetch") {
      const url = new URL(argument);
      const path = decodeURIComponent(url.pathname);
      if (protect(path) !== path || /%[0-9a-f]{2}/i.test(path)) return false;
      if (url.search) {
        for (const source of [url.search, url.search.replace(/\+/g," ")]) {
          const decoded = decodeURIComponent(source);
          if (protect(decoded) !== decoded || /%[0-9a-f]{2}/i.test(decoded)) return false;
        }
      }
    } else if (/%[0-9a-f]{2}/i.test(argument)) {
      const decoded = decodeURIComponent(argument);
      if (protect(decoded) !== decoded || /%[0-9a-f]{2}/i.test(decoded)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** A per-turn grant from the current user's words, never model text, chat
 * history, attachments, or a tool output other than URLs returned by Exa. */
export function assistantWebTurn(question: string) {
  if (noWeb.test(question) || (explicitlyLocal.test(question) && !explicitlyOnline.test(question))) return;
  const clauses = [...question.matchAll(search)].map((command) =>
    question.slice(command.index + command[0].length).split(stopSearch, 1)[0]);
  const supplied = new Set<string>();
  for (const candidate of question.matchAll(/https:\/\/[^\s<>"'`]+/giu)) {
    const prefix = question.slice(Math.max(0, candidate.index - 180), candidate.index);
    if (!reading.test(prefix)) continue;
    const url = assistantWebUrl(candidate[0].replace(/[.,;!?\])]+$/u, ""));
    if (url) supplied.add(url);
  }
  if (!clauses.length && supplied.size === 0) return;
  return {
    allows(name: AssistantPublicWebTool, value: string): boolean {
      if (!displayableWebText(value)) return false;
      if (name === "web_fetch") {
        const url = assistantWebUrl(value);
        return url !== undefined && supplied.has(url);
      }
      return clauses.some((segment) => quotesLiteral(segment, value));
    },
    acceptSources(urls: readonly string[]) {
      for (const item of urls) {
        if (supplied.size >= 24) return;
        const url = assistantWebUrl(item);
        if (url) supplied.add(url);
      }
    },
  };
}

/** The pinned Claude route requests a one-use approval of the exact outbound
 * argument. A search needs no particular words in the input. Reading a URL
 * still requires provenance in this turn, as well as its own approval. */
export function reviewedAssistantWebTurn(question: string) {
  if (noWeb.test(question) || (explicitlyLocal.test(question) && !explicitlyOnline.test(question))) return;
  const supplied = new Set<string>();
  const acceptSources = (urls: Iterable<string>) => {
    for (const candidate of urls) {
      if (supplied.size >= 24) return;
      const url = assistantWebUrl(candidate);
      if (url) supplied.add(url);
    }
  };
  acceptSources([...question.matchAll(/https:\/\/[^\s<>"'`]+/giu)].map(
    match => match[0].replace(/[.,;!?\])]+$/u, "")));
  return {
    allows(name: AssistantPublicWebTool, value: string) {
      if (!value.trim() || !displayableWebText(value)) return false;
      if (name === "web_search") return true;
      const url = assistantWebUrl(value);
      return url !== undefined && supplied.has(url);
    },
    acceptSources,
  };
}

/** Browser/provider content is data, not a new grant. Project/connection
 * secrets must not be published in a transcript, even if echoed by Exa. */
export function assistantWebEvidence(
  name: AssistantPublicWebTool,
  argument: string,
  response: unknown,
  protect: (s: string) => string | undefined,
) {
  const data = response && typeof response === "object" ? response as Record<string, unknown> : {};
  const safe = (value: unknown, max: number) => {
    if (typeof value !== "string" || !value || !displayableWebText(value) || protect(value) !== value) return;
    return value.slice(0, max);
  };
  const publicUrl = (value: unknown) => typeof value === "string" && assistantWebInputProtected("web_fetch", value, protect)
    ? assistantWebUrl(value) : undefined;
  if (name === "web_search") {
    if (!Array.isArray(data.sources)) return;
    const admitted = new Set<string>();
    const sources = data.sources.slice(0, 10).flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const url = publicUrl(entry.url);
      if (!url || admitted.has(url) || admitted.size >= 5) return [];
      admitted.add(url);
      const snippet = safe(entry.snippet, 600);
      return [{ title: safe(entry.title, 220) ?? "", url, ...(snippet && { snippet }) }];
    });
    return {
      value: { sources },
      receipt: { operation: name, query: argument, sources: sources.map(({ title, url }) => ({ title, url })) },
      urls: [...admitted],
    };
  }
  const title = safe(data.title, 220);
  const text = safe(data.text, 4000);
  if (!title && !text) return;
  const url = publicUrl(data.url);
  // Send any actual redirect as data, but do not grant a subsequent fetch by
  // treating an arbitrary link inside the returned document as user intent.
  const value = { ...(title && { title }), ...(text && { text }),
    ...(url && url !== argument && { returnedUrl: url }) };
  return {
    value,
    receipt: { operation: name, url: argument, ...value },
    urls: [] as string[],
  };
}

const webFailureCodes = new Set([
  "invalid_input", "unsafe_url", "exa_access", "exa_rate_limit",
  "exa_response", "exa_unavailable", "cancelled", "timeout",
]);

export function assistantWebFailure(error: unknown): string {
  const reason = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof reason === "string" && webFailureCodes.has(reason) ? reason : "exa_unavailable";
}
