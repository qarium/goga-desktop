import { z } from "zod";
import { scopeRefSchema, type ScopeRef } from "./context";

const failureSchema = z.strictObject({
  desktopOperationFailure: z.literal(1),
  message: z.string().max(4096),
  diagnosticRef: z.uuidv4(),
  scope: scopeRefSchema.nullable(),
});
export type DesktopOperationFailure = z.infer<typeof failureSchema>;

export function desktopOperationFailure(message: string, diagnosticRef: string, scope: ScopeRef | null): DesktopOperationFailure {
  return { desktopOperationFailure: 1, message: message.slice(0,4096), diagnosticRef, scope };
}

export function readDesktopOperationFailure(value: unknown): DesktopOperationFailure | undefined {
  const parsed = failureSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Constructed in the renderer, never serialized as an Electron rejection. */
export class DesktopOperationError extends Error {
  readonly diagnosticRef: string;
  readonly scope: ScopeRef | null;
  constructor(failure: DesktopOperationFailure) {
    super(failure.message);
    this.diagnosticRef = failure.diagnosticRef;
    this.scope = failure.scope;
  }
}
