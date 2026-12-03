import { isSafeEarlierAssistantMarkdown, readAssistantClosedAnswer } from "./live-answer";

const envelopeStart = /^(?:\x60\x60\x60(?:json)?[ \t]*\r?\n[ \t\r\n]*)?\{\s*"(?:answer|proposal|profilePatch|sources|operations)"\s*(?::|$)/u;
const inlineEnvelope = /\{\s*"(?:answer|proposal|profilePatch|sources|operations)"\s*(?::|$)/gu;
const fenced = /^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/u;
const closedFenceWithProse = /^(?:\x60){3}[ \t]*\r?\n\s*\S/mu;

function wholeAnswer(envelope: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(envelope.trim().replace(fenced, "$1"));
    if (parsed && typeof parsed === "object" && Object.hasOwn(parsed, "answer") &&
        "answer" in parsed && typeof parsed.answer === "string" && parsed.answer.trim())
      return parsed.answer;
  } catch {
    // This also rejects a JSON example followed by more Markdown.
  }
}

function inMarkdownCode(prefix: string): boolean {
  const lines = prefix.split("\n");
  const last = lines.pop()!;
  let fence = "";
  for (const line of lines) {
    const unquoted = line.replace(/^(?:[ \t]*>[ \t]?)+/u, "");
    const marker = /^[ \t]*(\x60{3,}|~{3,})(.*)$/u.exec(unquoted);
    if (!marker) continue;
    if (!fence) fence = marker[1];
    else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = "";
  }
  if (fence || /^(?: {4}|\t|[ \t]*>)/u.test(last)) return true;
  let delimiter = 0;
  for (const run of last.matchAll(/(?<!\\)\x60+/gu)) {
    if (!delimiter) delimiter = run[0].length;
    else if (delimiter === run[0].length) delimiter = 0;
  }
  return delimiter !== 0;
}

const encodeAnswer = (answer: string) => JSON.stringify({ answer });

/** Native Claude labels each distinct message even within one prompt turn.
 * Keep those boundaries for presentation, not for session checkpoint proof. */
export class ClaudeAcpResponse {
  private readonly groups: { id: string | undefined; text: string }[] = [];
  private units = 0;

  constructor(private readonly protectedValues: readonly string[] = []) {}

  push(id: string | undefined, text: string): number {
    if (!text) return this.units;
    const last = this.groups.at(-1);
    if (last && last.id === id) last.text += text;
    else this.groups.push({ id, text });
    return this.units += text.length;
  }

  raw(): string {
    return this.groups.map(group => group.text).join("");
  }

  preview(): readonly string[] {
    return this.groups.map(group => group.text);
  }

  private markdownWithEarlierMessages(last: string, encodeStandalone = false): string {
    const output = [last];
    let units = last.length;
    for (let i = this.groups.length - 2; i >= 0; i--) {
      const text = this.groups[i].text.trimEnd();
      const first = text.trimStart();
      // Earlier agent messages are visible prose, not authority to construct a
      // proposal. Do not resurrect an earlier structured or malformed payload.
      if (!first || /^(?:\{|\[\s*[\[{"])/u.test(first) || envelopeStart.test(first) ||
          !isSafeEarlierAssistantMarkdown(text, this.protectedValues)) continue;
      let structured = false;
      let scans = 0;
      for (const m of first.matchAll(inlineEnvelope)) {
        if (++scans <= 12 && inMarkdownCode(first.slice(0, m.index))) continue;
        structured = true;
        break;
      }
      if (structured) continue;
      if (units + text.length + 2 > 196608) break;
      units += text.length + 2;
      output.push(text);
    }
    return encodeStandalone && output.length === 1 ? encodeAnswer(last) : output.reverse().join("\n\n");
  }

  finish(): string {
    const markdown = this.groups.at(-1)?.text.trimEnd() ?? "";
    const final = markdown.trimStart();
    if (envelopeStart.test(final)) {
      const firstLineIndent = markdown.slice(0, markdown.length - final.length).split("\n").at(-1)!;
      if (firstLineIndent.length >= 4 || firstLineIndent.includes("\t"))
        return this.markdownWithEarlierMessages(markdown, true); // Keep indented code inert after parser trimming.
      if (final.startsWith("\x60\x60\x60") && closedFenceWithProse.test(final.slice(final.indexOf("\n") + 1)))
        return this.markdownWithEarlierMessages(markdown, true); // This is a Markdown example followed by prose.
      if (this.groups.length === 1) return final;
      // Mixed text is not a trusted structured response. No proposal, profile
      // edit, tree operation or source escapes this answer-only projection.
      return encodeAnswer(wholeAnswer(final) ?? readAssistantClosedAnswer(final) ?? "");
    }
    // Compatibility for adapters without IDs or a single mixed message. Only
    // interpret a complete terminal envelope outside Markdown code. Bound the
    // number of candidates for pathological generated code.
    let scans = 0;
    for (const match of final.matchAll(inlineEnvelope)) {
      if (++scans > 12) break;
      const prefix = final.slice(0, match.index);
      if (inMarkdownCode(prefix)) continue;
      const tail = final.slice(match.index);
      const answer = wholeAnswer(tail);
      if (answer !== undefined) return encodeAnswer(answer);
      if (/[\p{L}\p{N}.!?)]$/u.test(prefix) && !/[\r\n]\s*\S/u.test(tail))
        return prefix; // Malformed embedded trailer after glued prose; do not mine its strings.
    }
    return this.markdownWithEarlierMessages(markdown);
  }
}
