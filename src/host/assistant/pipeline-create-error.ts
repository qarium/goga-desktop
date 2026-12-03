import type { AssistantPipelineCreateFailure } from "../../shared/assistant";

const messages: Record<AssistantPipelineCreateFailure, string> = {
  invalid_input: "Desktop rejected the new pipeline's name or source. Do not claim it was created.",
  invalid_yaml: "Desktop rejected the new pipeline because its YAML syntax is invalid. No file was written.",
  denied: "Desktop did not obtain permission to create this pipeline. Do not retry the write.",
  cancelled: "The pipeline creation request was cancelled. Do not claim the file was created.",
  already_exists: "The pipeline destination already exists. Desktop will not overwrite it.",
  unavailable: "Desktop could not confirm pipeline creation in this workspace. Do not claim the file was created.",
};

/** Only host-created reason codes cross the broker boundary. Do not preserve
 * raw parse diagnostics, filesystem errors, paths, or source in this error. */
export class AssistantPipelineCreateError extends Error {
  constructor(readonly reason: AssistantPipelineCreateFailure) {
    super(messages[reason]);
    this.name = "AssistantPipelineCreateError";
  }
}

export function pipelineCreateErrorResult(error: AssistantPipelineCreateError) {
  return {
    isError: true,
    content: [{
      type: "text",
      text: JSON.stringify({ code: error.reason, message: messages[error.reason] }),
    }],
  };
}
