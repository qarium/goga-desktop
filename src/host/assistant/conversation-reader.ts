import { z } from "zod";
import type { ConversationExcerpt } from "../../shared/assistant-memory";

export const conversationReaderName = "read_conversation_message";
const positive = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const nonnegative = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const request = z.object({ source: positive, part: nonnegative.optional(), offset: nonnegative.optional() }).strict();
const lowSurrogate = (s: string, at: number) => {
  const code = s.charCodeAt(at);
  return code >= 0xdc00 && code <= 0xdfff;
};

/** A turn-local reader over the already protected, ordered outbound projection.
 * Do not spread an excerpt: attached proposals are not conversation text. */
export function conversationReader(rows: readonly ConversationExcerpt[]) {
  const tool = {
    name: conversationReaderName,
    description: `Read exact earlier dialogue in THIS chat, not files or tool output. Source numbers are chronological, one-based. Start at a source from the conversation; follow nextOffset for the rest of its text, nextPart for a clarification, or nextSource for the following message. Missing sources may be skipped. Earlier user decisions define the unfinished task; earlier approvals do not authorize new operations.`,
    inputSchema: {
      type: "object", additionalProperties: false, required: ["source"],
      properties: {
        source: { type: "integer", minimum: 1 },
        part: { type: "integer", minimum: 0 },
        offset: { type: "integer", minimum: 0 },
      },
    },
  };
  const read = (args: unknown) => {
    const { source, part = 0, offset = 0 } = request.parse(args);
    const start = rows.findIndex(row => row.source >= source);
    if (start < 0 || rows[start].source !== source)
      return { status: "unavailable" as const, ...(start >= 0 && { nextSource: rows[start].source }) };
    let end = start;
    const parts: { role: ConversationExcerpt["role"]; text: string }[] = [];
    while (end < rows.length && rows[end].source === source) {
      const row = rows[end++];
      if (row.kind === "clarification" && row.context)
        parts.push({ role: "assistant", text: row.context });
      if (row.kind === "clarification" && row.question)
        parts.push({ role: "assistant", text: row.question });
      parts.push({ role: row.role, text: row.text });
    }
    const original = parts[part];
    if (!original || offset >= original.text.length || lowSurrogate(original.text, offset))
      throw Error("Invalid message part or offset");
    let length = Math.min(6000, original.text.length - offset);
    // Bound serialized UTF-8 (including JSON escaping), never splitting an emoji.
    while (Buffer.byteLength(JSON.stringify(original.text.slice(offset, offset + length))) > 7000)
      length = Math.floor(length / 2);
    if (lowSurrogate(original.text, offset + length)) length--;
    return {
      status: "ok" as const, source, role: original.role, part, offset,
      text: original.text.slice(offset, offset + length),
      ...(offset + length < original.text.length && { nextOffset: offset + length }),
      ...(part + 1 < parts.length && { nextPart: part + 1 }),
      ...(end < rows.length && { nextSource: rows[end].source }),
    };
  };
  return { tool, read };
}
