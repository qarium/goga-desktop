import type { AssistantTurnProgress } from "../../shared/assistant";
import { hasKnownAssistantCredential, scrub } from "./redaction";

export type AssistantPreviewListener = (text: string, phase?: AssistantTurnProgress["phase"]) => void;

const previewIntervalMs = 80;
const maxPreviewUnits = 24 * 1024;
const maxScanUnits = 160 * 1024;
const answerHeader =
  /^\s*(?:```(?:json)?[ \t]*\r?\n[ \t\r\n]*)?\{[ \t\r\n]*"answer"[ \t\r\n]*:[ \t\r\n]*"/u;
const isWhite = (s: string) =>
  s === " " || s === "\t" || s === "\r" || s === "\n";
const earlyCredential =
  /-----begin\b|\b(?:bearer|basic)\b|\b(?:sk-[\w-]|gh[pousr]_[\w-]|github_pat_[\w-]|(?:glpat|xox[baprs])-[\w-]|eyJ[\w-]|(?:AKIA|ASIA)[A-Z0-9]|[\w.-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|COOKIE|API[\s_-]*KEY|OTP|(?:verification|recovery)[\s_-]+code)[\w.-]*["']?\s*[:=])/iu;
const longTerm = /[\w.-]{129}/u;
const uncertainProse =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ud800-\udfff]/u;

function decodedAnswer(
  raw: string,
  start: number,
): { decoded: string; boundary: number; closed: boolean; afterAnswer?: number } | undefined {
  let decoded = "",
    boundary = 0,
    high = "",
    cursor = start;
  while (cursor < raw.length && decoded.length < maxPreviewUnits) {
    let unit = raw[cursor++];
    if (unit === '"') {
      // Do not show a broken string, or any text from another JSON field.
      const next = raw.slice(cursor).trimStart();
      const followingKey = next[0] === "," && next.slice(1).trimStart()[0];
      if (
        high ||
        (next[0] !== undefined && next[0] !== "," && next[0] !== "}") ||
        (followingKey && followingKey !== '"')
      )
        return;
      return { decoded, boundary, closed: true, afterAnswer: cursor };
    }
    if (unit === "\\") {
      if (cursor === raw.length) break;
      const escaped = raw[cursor++];
      if (escaped === "u") {
        const hex = raw.slice(cursor, cursor + 4);
        if (!/^[a-f0-9]{0,4}$/i.test(hex)) return;
        if (hex.length < 4) break;
        unit = String.fromCharCode(Number.parseInt(hex, 16));
        cursor += 4;
      } else if (escaped === '"' || escaped === "\\" || escaped === "/") {
        unit = escaped;
      } else if (escaped === "n") unit = "\n";
      else if (escaped === "r") unit = "\r";
      else if (escaped === "t") unit = "\t";
      else return;
    } else if (unit.charCodeAt(0) < 32) return;

    const code = unit.charCodeAt(0);
    if ((code < 32 && !isWhite(unit)) || code === 127) return;
    if (high) {
      if (code < 0xdc00 || code > 0xdfff) return;
      decoded += high + unit;
      high = "";
    } else if (code >= 0xd800 && code <= 0xdbff) {
      high = unit;
    } else if (code >= 0xdc00 && code <= 0xdfff) return;
    else {
      decoded += unit;
      if (isWhite(unit)) boundary = decoded.length;
    }
  }
  return { decoded, boundary, closed: false };
}

// A textual ACP response can be ordinary prose. Stop before the first
// ambiguous structure: it may be a machine-readable proposal or tool payload.
// Never interpret raw JSON, fenced blocks or diagnostics as displayable prose.
const proseStart = /^(?:[\p{L}\p{N}]|#{1,6}\s|[-+*>]\s)/u;
const serviceLine =
  /(?:^|\n)[ \t]*(?:#{1,6}[ \t]+)?(?:(?:thoughts?|thinking|analysis|reasoning|tool(?:[ _-]+(?:calls?|results?|output|arguments))?|proposal|proposed[ \t]+patch|sources|profilePatch|operations)(?:[ \t]*:|[ \t]*(?=\r?\n|$))|diff --git\s|<(?:analysis|thinking|tool)\b)/iu;
type LiveFormat = { plain?: boolean; completeOnly?: boolean; detectDraft?: boolean; finished?: boolean; inlineCode?: boolean };

export function isSafeEarlierAssistantMarkdown(text: string, protectedValues: readonly string[]) {
  return !serviceLine.test(text) && !uncertainProse.test(text) &&
    !earlyCredential.test(text) && !hasKnownAssistantCredential(text) && scrub(text) === text &&
    !protectedValues.some(secret => secret && text.includes(secret));
}

function plainStructureBoundary(text: string, inlineSpans?: [number, number][]): number {
  if (!inlineSpans) {
    const next = text.search(/[\[{<`~]/u);
    return next < 0 ? text.length : next;
  }
  // A complete inline filename or command word is ordinary Markdown. Keep
  // withholding open spans, fences and anything that might be a payload.
  const marker = /[\[{<`~]/gu;
  for (let next = marker.exec(text); next; next = marker.exec(text)) {
    if (next[0] !== "`") return next.index;
    const code = /^`[\p{L}\p{M}\p{N}._/ -]{1,128}`(?!`)/u.exec(text.slice(next.index, next.index + 131));
    if (!code) return next.index;
    marker.lastIndex = next.index + code[0].length;
    inlineSpans.push([next.index, marker.lastIndex]);
  }
  return text.length;
}

function decodedProse(raw: string, finished = false, inlineCode = false) {
  const text = raw.trimStart().slice(0, maxPreviewUnits + 1);
  if (!proseStart.test(text)) return;
  const diagnostic = text.search(serviceLine);
  const inlineSpans: [number, number][] | undefined = inlineCode ? [] : undefined;
  const end = Math.min(
    maxPreviewUnits,
    plainStructureBoundary(text, inlineSpans),
    diagnostic < 0 ? text.length : diagnostic,
  );
  const decoded = text.slice(0, end);
  // We cannot know yet whether the last word is complete.
  let boundary = finished ? decoded.length : Math.max(
    decoded.lastIndexOf(" "), decoded.lastIndexOf("\t"),
    decoded.lastIndexOf("\r"), decoded.lastIndexOf("\n"),
  ) + 1;
  const span = inlineSpans?.find(([start, stop]) => start < boundary && boundary < stop);
  if (span) boundary = span[1] <= end ? span[1] : span[0];
  return { decoded, boundary, closed: false };
}

/** Project only recognized user-facing text; never stream raw proposal data.
 * Hold incomplete tokens/escapes, and defer credential-shaped answers to
 * the final reply path instead of trying to mask independent deltas. */
export function readAssistantLiveAnswer(
  raw: string,
  protectedValues: readonly string[] = [],
  format?: Pick<LiveFormat, "plain" | "completeOnly" | "inlineCode">,
): string | undefined {
  return projectLiveAnswer(raw, protectedValues, format)?.text;
}

function projectLiveAnswer(
  raw: string,
  protectedValues: readonly string[],
  { plain = true, completeOnly = false, detectDraft = false, finished = false, inlineCode = false }: LiveFormat = {},
) {
  if (raw.length > maxScanUnits) return;
  const header = answerHeader.exec(raw);
  const value = header
    ? decodedAnswer(raw, header[0].length)
    : plain ? decodedProse(raw, finished, inlineCode) : undefined;
  if (!value || (completeOnly && !value.closed)) return;
  const { decoded, boundary, closed } = value;
  if (
    uncertainProse.test(decoded) ||
    // Limit backtracking in the shared credential rules on unbroken terms.
    longTerm.test(decoded) ||
    earlyCredential.test(decoded) ||
    hasKnownAssistantCredential(decoded)
  )
    return;
  // Stop at the first word of a configured secret, even if its later words
  // have not arrived yet, including multiline values.
  if (
    protectedValues.some((item) => {
      const first = item.trim().split(/\s+/u, 1)[0];
      return first && decoded.includes(first);
    })
  )
    return;
  const stable = closed ? decoded : decoded.slice(0, boundary);
  const safe = scrub(stable);
  const visible = safe.trimEnd();
  // Markdown consumers need real blank lines even before the next word arrives.
  // Keep whitespace through the last line break byte-for-byte; it becomes
  // part of the interior on the next update (including CRLF/hard breaks).
  const end = Math.max(visible.length, safe.lastIndexOf("\n") + 1);
  if (!visible.trim()) return;
  // Only a sibling field immediately after the decoded answer is a reliable
  // early signal. Other field orders can stay in the generic working state.
  const phase = detectDraft && "afterAnswer" in value && typeof value.afterAnswer === "number" &&
    /^\s*,\s*"proposal"\s*:\s*\{/u.test(raw.slice(value.afterAnswer))
      ? "preparing-draft" as const : undefined;
  return { text: safe.slice(0, end), phase };
}

/** Preserve user-facing prose from a damaged envelope only if its first
 * answer field was decoded completely. Nothing after it is recovered. */
export function readAssistantClosedAnswer(raw: string): string | undefined {
  return readAssistantLiveAnswer(raw, [], { plain: false, completeOnly: true });
}

function projectLiveMessages(
  messages: readonly string[],
  protectedValues: readonly string[],
  format?: Pick<LiveFormat, "plain" | "detectDraft" | "inlineCode">,
) {
  if (messages.length === 1)
    return projectLiveAnswer(messages[0], protectedValues, format);
  let text = "";
  for (let i = 0; i < messages.length; i++) {
    const safe = projectLiveAnswer(messages[i], protectedValues, {
      ...format, detectDraft: false, finished: i < messages.length - 1,
    });
    if (!safe) continue;
    const next = text ? "\n\n" + safe.text : safe.text;
    if (text.length + next.length <= maxPreviewUnits) text += next;
    else {
      text += next.slice(0, maxPreviewUnits - text.length).replace(/[\ud800-\udbff]$/u, "");
      break;
    }
  }
  return text ? { text, phase: undefined } : undefined;
}

/** Coalesce bursts of provider deltas. The callback always receives the
 * complete sanitized snapshot, never tool data, syntax, or reasoning. */
export function subscribeAssistantLiveAnswer(
  read: () => string | readonly string[],
  publish: AssistantPreviewListener,
  protectedValues: readonly string[] = [],
  format?: Pick<LiveFormat, "plain" | "detectDraft" | "inlineCode">,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = "";
  let lastPhase: AssistantTurnProgress["phase"];
  let closed = false;
  return {
    update() {
      if (closed || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (closed) return;
        const output = read();
        const next = typeof output === "string" ? projectLiveAnswer(output, protectedValues, format)
          : projectLiveMessages(output, protectedValues, format);
        if (!next || !next.text.startsWith(last) || (next.text === last && next.phase === lastPhase)) return;
        last = next.text;
        lastPhase = next.phase;
        try {
          if (next.phase) publish(next.text, next.phase);
          else publish(next.text);
        } catch {
          // A presentation callback cannot fail the authoritative final reply.
        }
      }, previewIntervalMs);
    },
    close() {
      closed = true;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
