import { z } from "zod";
import { terminalSessionRefSchema } from "./terminal";

export const TERMINAL_FRAME_BYTES = 16384;
export const TERMINAL_SOURCE_BYTES = 65536;
export const TERMINAL_COMMAND_OSC = 6973;
export const TERMINAL_COMMAND_BYTES = 2048;
export const TERMINAL_EXCERPT_BYTES = 8000;
export const TERMINAL_EXCERPT_LINES = 50;
export const TERMINAL_SELECTION_CHARS = 4000;
export const TERMINAL_SELECTION_LINES = 40;
const utf8 = new TextEncoder();
export const terminalCommandTokenSchema = z.string().regex(/^[0-9a-f]{32}$/);
const terminalCommandFields = z.strictObject({
  command: z.string().min(1).max(TERMINAL_COMMAND_BYTES)
    .refine(value => utf8.encode(value).byteLength <= TERMINAL_COMMAND_BYTES && !!value.trim()),
  output: z.string().max(TERMINAL_EXCERPT_BYTES)
    .refine(value => utf8.encode(value).byteLength <= TERMINAL_EXCERPT_BYTES &&
      (value.match(/\n/g)?.length ?? 0) < TERMINAL_EXCERPT_LINES),
  truncated: z.literal(true).optional(),
});
export const terminalCommandExcerptSchema = z.union([
  terminalCommandFields.extend({ exitCode: z.number().int().min(0).max(255) }),
  terminalCommandFields.extend({ running: z.literal(true) }),
]);
export type TerminalCommandExcerpt = z.infer<typeof terminalCommandExcerptSchema>;
export type TerminalExcerpt = string | TerminalCommandExcerpt;
export const terminalGrantSchema = terminalSessionRefSchema
  .extend({ capability: z.string().uuid() })
  .strict();
export type TerminalGrant = z.infer<typeof terminalGrantSchema>;
export const terminalAckSchema = terminalGrantSchema
  .extend({ sequence: z.number().int().positive().safe() })
  .strict();
export type TerminalAck = z.infer<typeof terminalAckSchema>;
export const terminalFrameSchema = terminalAckSchema
  .extend({
    text: z
      .string()
      .min(1)
      .max(TERMINAL_FRAME_BYTES)
      .refine(
        (s) => new TextEncoder().encode(s).byteLength <= TERMINAL_FRAME_BYTES,
      ),
  })
  .strict();
export type TerminalFrame = z.infer<typeof terminalFrameSchema>;
export const terminalScreenInputSchema = terminalGrantSchema
  .extend({
    text: z
      .string()
      .min(1)
      .max(TERMINAL_SOURCE_BYTES)
      .refine(
        (s) => new TextEncoder().encode(s).byteLength <= TERMINAL_SOURCE_BYTES,
      ),
  })
  .strict();
export const terminalScreenResizeSchema = terminalGrantSchema
  .extend({
    cols: z.number().int().min(2).max(1000),
    rows: z.number().int().min(1).max(1000),
  })
  .strict();
export function sameTerminalGrant(a: TerminalGrant, b: TerminalGrant): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.generation === b.generation &&
    a.capability === b.capability
  );
}
export const terminalExcerptReplySchema = terminalGrantSchema.extend({
  requestId: z.string().uuid(),
  text: z.string().max(TERMINAL_SELECTION_CHARS).refine(s => s.split("\n").length <= TERMINAL_SELECTION_LINES).optional(),
  commandExcerpt: terminalCommandExcerptSchema.optional(),
}).strict().refine(value => (value.text === undefined) !== (value.commandExcerpt === undefined));
export const terminalScreenCommandSchema = z.discriminatedUnion("kind", [
  z.object({kind:z.literal("excerpt"),grant:terminalGrantSchema,requestId:z.string().uuid(),folded:z.literal(true).optional()}).strict(),
  z.object({ kind: z.literal("language"), language: z.string().max(35) }).strict(),
  z.object({
    kind: z.literal("grant"), grant: terminalGrantSchema,
    commandToken: terminalCommandTokenSchema.optional(),
  }).strict(),
  z
    .object({
      kind: z.literal("select"),
      focus: z.boolean().optional(),
      interactive: z.boolean().optional(),
      grant: terminalGrantSchema.nullable(),
    })
    .strict(),
  z.object({ kind: z.literal("exited"), grant: terminalGrantSchema }).strict(),
  z.object({ kind: z.literal("lost"), grant: terminalGrantSchema }).strict(),
  z.object({ kind: z.literal("remove"), grant: terminalGrantSchema }).strict(),
]);
export type TerminalScreenCommand = z.infer<typeof terminalScreenCommandSchema>;
export const terminalScreenLinkSchema = terminalGrantSchema
  .extend({
    url: z
      .string()
      .min(1)
      .max(4096)
      .refine((value) => {
        if (
          /[\s\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(
            value,
          )
        )
          return false;
        try {
          const url = new URL(value);
          return (
            (url.protocol === "https:" || url.protocol === "http:") &&
            !!url.hostname &&
            !url.username &&
            !url.password
          );
        } catch {
          return false;
        }
      }),
  })
  .strict();
export interface TerminalScreenBridge {
  excerpt?(reply:z.infer<typeof terminalExcerptReplySchema>):void;
  ready(): void;
  link(value: TerminalGrant & { url: string }): void;
  input(value: TerminalGrant & { text: string }): void;
  resize(value: TerminalGrant & { cols: number; rows: number }): void;
  ack(value: TerminalAck): void;
  fault(value: TerminalGrant): void;
  onFrame(listener: (value: unknown) => void): () => void;
  onCommand(listener: (value: unknown) => void): () => void;
}
