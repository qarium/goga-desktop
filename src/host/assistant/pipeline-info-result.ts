import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { hasKnownAssistantCredential, scrub } from "./redaction";

// Leave room in the 13,000-unit durable receipt for its path and envelope.
const stageListBytes = 12_000;
const fitsStageReceipt = (ids: string[]) => Buffer.byteLength(JSON.stringify(ids)) <= stageListBytes;
const stageId = z
  .string()
  .min(1)
  .max(180)
  .regex(/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}._:@-]*$/u)
  .refine(
    (id) =>
      !id.includes("..") &&
      Buffer.byteLength(id) <= 180 &&
      scrub(id) === id &&
      !hasKnownAssistantCredential(id),
  );
const reasons = z.enum([
  "invalid_request",
  "file_unavailable",
  "changed",
  "command_failed",
  "invalid_card",
  "unavailable",
  "timeout",
  "output_limit",
]);
const diagnosticSchema = z.strictObject({
  code: z.enum([
    "unknown_stage",
    "duplicate_stage",
    "invalid_dependency",
    "invalid_workflow",
    "invalid_yaml",
    "pipeline_missing",
    "invalid_pipeline",
    "template_error",
    "environment",
    "command_error",
  ]),
  hint: z
    .enum([
      "missing_body_separator",
      "missing_name_description",
      "missing_stage_name_title",
      "stage_mapping_required",
      "dependency_list_required",
      "use_communication",
      "use_roles",
      "use_manual_trigger",
      "use_workflow_stages",
    ])
    .optional(),
  line: z.number().int().min(1).max(1_000_000).optional(),
  column: z.number().int().min(1).max(1_000_000).optional(),
});
export const pipelineInfoResultSchema = z.union([
  z
    .strictObject({
      exitCode: z.literal(0),
      stageCount: z.number().int().nonnegative(),
      stageIds: z.array(stageId),
      reason: z.never().optional(),
      diagnostic: z.never().optional(),
    })
    .refine(
      ({ stageCount, stageIds }) =>
        stageIds.length === stageCount &&
        new Set(stageIds).size === stageCount &&
        fitsStageReceipt(stageIds),
    ),
  z.strictObject({
    exitCode: z.number().int().min(0).max(255).nullable(),
    reason: reasons,
    diagnostic: diagnosticSchema.optional(),
    stageIds: z.never().optional(),
    stageCount: z.never().optional(),
  }),
]);
export type PipelineInfoResult = z.infer<typeof pipelineInfoResultSchema>;
export type PipelineInfoDiagnostic = z.infer<typeof diagnosticSchema>;
export type PipelineInfoReason = z.infer<typeof reasons>;

// A successful arbitrary launcher with empty output (or a usage banner) isn't an info card.
// Goga prints display name/description, a separator, stage id/title pairs and optional provenance.
function assistantCardResult(
  stdout: Buffer,
  protectedValues: readonly string[],
): PipelineInfoResult {
  const text = stripVTControlCharacters(
    new TextDecoder("utf-8", { fatal: true }).decode(stdout),
  ).replace(/\r\n/g, "\n");
  const separator = text.indexOf("\n\n---\n");
  if (
    separator < 0 ||
    !/^name: [\s\S]*?\ndescription: /.test(text.slice(0, separator))
  )
    return { exitCode: 0, reason: "invalid_card" };
  const lines = text
    .slice(separator + 6)
    .replace(/\n+$/, "")
    .split("\n");
  const ids: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (i === lines.length - 1 && /^tools: \S/.test(line)) break;
    if (line.startsWith("* ")) {
      const stage = /^\* ([^\s]+):$/.exec(line);
      if (!stage || !/^    title: /.test(lines[++i] ?? ""))
        return { exitCode: 0, reason: "invalid_card" };
      ids.push(stage[1]);
    } else if (!ids.length) return { exitCode: 0, reason: "invalid_card" };
    // A YAML display title may span several lines. Never expose its content.
  }
  // Bound identifiers before serializing and never truncate a successful composition.
  if (!fitsStageReceipt(ids))
    return { exitCode: 0, reason: "output_limit" };
  if (
    ids.some((id) =>
      protectedValues.some(
        (v) => id === v || (v.length >= 6 && id.includes(v)),
      ),
    )
  )
    return { exitCode: 0, reason: "invalid_card" };
  return pipelineInfoResultSchema.parse({
    exitCode: 0,
    stageCount: ids.length,
    stageIds: ids,
  });
}

// Keep arbitrary project code, hooks, output excerpts and environment values outside the model.
// Known structural messages convey the correction directly; unknown diagnostics stay generic.
function assistantInfoDiagnostic(stderr: Buffer): PipelineInfoDiagnostic {
  const text = stripVTControlCharacters(
    stderr.subarray(-16_384).toString("utf8"),
  );
  const diagnostic: PipelineInfoDiagnostic = { code: "command_error" };
  const hints: [RegExp, NonNullable<PipelineInfoDiagnostic["hint"]>][] = [
    [/missing body separator/i, "missing_body_separator"],
    [/header missing name\/description/i, "missing_name_description"],
    [
      /phase item missing name\/title|stage value missing title/i,
      "missing_stage_name_title",
    ],
    [/(?:phase item|stage value) must be a mapping/i, "stage_mapping_required"],
    [
      /stage depends_on must (?:be a list|contain only strings)/i,
      "dependency_list_required",
    ],
    [/interactive key is forbidden in stage body/i, "use_communication"],
    [/agents key is forbidden in stage body/i, "use_roles"],
    [/auto_run key is forbidden in stage body/i, "use_manual_trigger"],
    [
      /(?:buttons|reflect|memory_use|assistants|gates) key is forbidden in stage body/i,
      "use_workflow_stages",
    ],
  ];
  const hint = hints.find(([pattern]) => pattern.test(text))?.[1];
  if (hint) diagnostic.hint = hint;
  diagnostic.code = /unknown stage|stage .{0,240}not found/i.test(text)
    ? "unknown_stage"
    : /duplicate (?:stage|phase)/i.test(text)
      ? "duplicate_stage"
      : /depends_on|dependenc|cycle (?:in|detected)/i.test(text)
        ? "invalid_dependency"
        : /invalid yaml|while (?:scanning|parsing|constructing)|yaml\.(?:parser|scanner)|mapping values are not allowed/i.test(
              text,
            )
          ? "invalid_yaml"
          : /template error|UndefinedError|is undefined/i.test(text)
            ? "template_error"
            : /pipeline ['"][^'"]+['"] is missing/i.test(text)
              ? "pipeline_missing"
              : /malformed workflow|workflow syntax|workflow\.stages/i.test(
                    text,
                  )
                ? "invalid_workflow"
                : hint ||
                    /malformed pipeline|pipeline .{0,240}malformed|stage .{0,240}must be/i.test(
                      text,
                    )
                  ? "invalid_pipeline"
                  : /(?:docker|container).{0,100}(?:not found|daemon|unavailable)|cannot connect to the docker/i.test(
                        text,
                      )
                    ? "environment"
                    : "command_error";
  if (
    diagnostic.code === "invalid_yaml" ||
    diagnostic.code === "template_error"
  ) {
    const matches = Array.from(
      text.matchAll(/\bline (\d{1,6}), column (\d{1,6})\b/gi),
    );
    const where = matches.at(-1);
    if (where && Number(where[1]) > 0 && Number(where[2]) > 0) {
      diagnostic.line = Number(where[1]);
      diagnostic.column = Number(where[2]);
    }
  }
  return diagnostic;
}

export function pipelineInfoResultFromCommand(
  result: {
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stdout: Buffer;
    stderr: Buffer;
  },
  protectedValues: readonly string[],
): PipelineInfoResult {
  if (result.signal || result.exitCode !== 0)
    return {
      exitCode: result.exitCode,
      reason: "command_failed",
      diagnostic: assistantInfoDiagnostic(result.stderr),
    };
  try {
    return assistantCardResult(result.stdout, protectedValues);
  } catch {
    return { exitCode: 0, reason: "invalid_card" };
  }
}
